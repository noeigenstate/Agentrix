import { ErrorCode, RaftKVError } from '../errors.js';
import { decodeFrame, decodeJson, encodeFrame, encodeJson } from '../util/encoding.js';

function nonnegative(n) {
  return Number.isSafeInteger(n) && n >= 0;
}

function snapshotKey(meta) {
  if (!nonnegative(meta?.lastIncludedIndex) || !nonnegative(meta.lastIncludedTerm)) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid snapshot metadata');
  }
  return meta.lastIncludedIndex + ':' + meta.lastIncludedTerm;
}

export class SnapshotStore {
  #pending = new Map();

  constructor(disk, dir = 'snapshots') {
    this.disk = disk.namespace(dir);
  }

  loadLatest() {
    const bytes = this.disk.readFile('latest.bin');
    if (!bytes) return null;
    try {
      const frame = decodeFrame(bytes);
      if (!frame || frame.nextOffset !== bytes.length) throw new Error('Incomplete snapshot');
      const { payload } = frame;
      const start = 4 + payload.readUInt32BE(0);
      if (start > payload.length) throw new Error('Incomplete metadata');
      const meta = decodeJson(payload.subarray(4, start));
      snapshotKey(meta);
      return { meta, data: payload.subarray(start) };
    } catch {
      throw new RaftKVError(ErrorCode.IO_ERROR, 'Invalid snapshot');
    }
  }

  save(meta, data, { sync = true } = {}) {
    snapshotKey(meta);
    if (!(data instanceof Uint8Array)) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid snapshot data');
    const header = encodeJson(meta);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(header.length);
    const frame = encodeFrame(Buffer.concat([size, header, data]));
    this.disk.writeFile('latest.bin', frame, { sync });
  }

  writeChunk(meta, chunkIndex, totalChunks, chunkBuf, offset) {
    const key = snapshotKey(meta);
    if (!nonnegative(totalChunks) || !nonnegative(chunkIndex) || chunkIndex >= totalChunks || !nonnegative(offset) || !(chunkBuf instanceof Uint8Array)) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid snapshot chunk');
    }
    const pending = this.#pending.get(key) ?? { totalChunks, parts: new Map() };
    const old = pending.parts.get(chunkIndex);
    if (pending.totalChunks !== totalChunks || (old && (old.offset !== offset || !old.data.equals(chunkBuf)))) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Conflicting snapshot chunk');
    }
    if (old) return;
    pending.parts.set(chunkIndex, { offset, data: Buffer.from(chunkBuf) });
    this.#pending.set(key, pending);
  }

  commitChunks(meta, totalChunks) {
    const key = snapshotKey(meta);
    const pending = this.#pending.get(key);
    if (!pending || pending.totalChunks !== totalChunks || pending.parts.size !== totalChunks) {
      throw new RaftKVError(ErrorCode.IO_ERROR, 'Incomplete snapshot');
    }
    const chunks = [];
    let offset = 0;
    for (let i = 0; i < totalChunks; i++) {
      const part = pending.parts.get(i);
      if (part.offset !== offset) throw new RaftKVError(ErrorCode.IO_ERROR, 'Non-contiguous snapshot');
      chunks.push(part.data);
      offset += part.data.length;
    }
    this.save(meta, Buffer.concat(chunks));
    this.#pending.delete(key);
  }

  discardChunks(meta) {
    this.#pending.delete(snapshotKey(meta));
  }
}
