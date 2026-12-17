import { ErrorCode, RaftKVError } from '../errors.js';
import { crc32 } from '../util/crc32.js';
import { decodeJson, encodeFrame, encodeJson } from '../util/encoding.js';

function encodeRecords(records) {
  if (!Array.isArray(records)) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected an array of records');
  try {
    const frames = records.map(record => encodeFrame(encodeJson(record)));
    return frames.length === 1 ? frames[0] : Buffer.concat(frames);
  } catch {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid WAL record');
  }
}

// A damaged length can extend past EOF even when another complete frame follows.
function hasValidSuffix(buf, offset) {
  for (let i = offset + 1; i + 8 < buf.length; i++) {
    if (buf.readUInt32BE(i) !== buf.length - i - 8) continue;
    if (buf.readUInt32BE(i + 4) === crc32(buf.subarray(i + 8))) return true;
  }
  return false;
}

function readRecords(buf, limit = Infinity) {
  const records = [];
  let offset = 0;
  while (offset < buf.length && records.length < limit) {
    const start = offset + 8;
    const end = start > buf.length ? Infinity : start + buf.readUInt32BE(offset);
    const payload = buf.subarray(start, end);
    if (end > buf.length || crc32(payload) !== buf.readUInt32BE(offset + 4)) {
      if (end >= buf.length && !hasValidSuffix(buf, offset)) break;
      throw new RaftKVError(ErrorCode.IO_ERROR, 'Invalid WAL frame', { offset });
    }
    try {
      records.push(decodeJson(payload));
    } catch {
      throw new RaftKVError(ErrorCode.IO_ERROR, 'Invalid WAL JSON', { offset });
    }
    offset = end;
  }
  return { records, offset };
}

export class Wal {
  constructor(disk, relPath = 'wal.log') {
    this.disk = disk;
    this.relPath = relPath;
  }

  open() {
    const buf = this.disk.readFile(this.relPath);
    if (!buf) return [];
    const { records, offset } = readRecords(buf);
    if (offset < buf.length) this.disk.truncate(this.relPath, offset, { sync: true });
    return records;
  }

  append(record, { sync = true } = {}) {
    this.appendBatch([record], { sync });
  }

  appendBatch(records, { sync = true } = {}) {
    const bytes = encodeRecords(records);
    if (bytes.length) this.disk.appendFile(this.relPath, bytes, { sync });
  }

  truncateTo(recordCount, { sync = true } = {}) {
    if (!Number.isSafeInteger(recordCount) || recordCount < 0) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid WAL record count');
    }
    const buf = this.disk.readFile(this.relPath);
    if (!buf) return;
    const { offset } = readRecords(buf, recordCount);
    if (offset < buf.length) this.disk.truncate(this.relPath, offset, { sync });
  }

  rewrite(records, { sync = true } = {}) {
    this.disk.writeFile(this.relPath, encodeRecords(records), { sync });
  }

  sync() {
    this.disk.sync(this.relPath);
  }
}
