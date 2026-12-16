import { crc32 } from '../core/crc32.js';
import { ValidationError } from '../core/errors.js';
import { isPlainObject, validateIntInRange } from '../core/validators.js';

export const WAL_MAGIC = 'CMWL';
export const WAL_VERSION = 1;
export const WAL_HEADER_BYTES = 24;
export const WAL_MAX_PAYLOAD_BYTES = 16777216;

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function validateOp(op) {
  if (typeof op !== 'string' || op.length > 64 || !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/.test(op)) {
    throw new ValidationError('Invalid operation name', { details: { field: 'op' } });
  }
}

function checksum(frame) {
  return crc32(frame.subarray(WAL_HEADER_BYTES), crc32(frame.subarray(0, 20)));
}

export function encodeFrame({ lsn, op, at, data = null }) {
  validateIntInRange(lsn, 'lsn', 1, Number.MAX_SAFE_INTEGER);
  validateOp(op);
  validateIntInRange(at, 'at', 0, Number.MAX_SAFE_INTEGER);
  const json = JSON.stringify({ op, at, data });
  const length = Buffer.byteLength(json);
  if (length > WAL_MAX_PAYLOAD_BYTES) {
    throw new ValidationError('WAL frame too large', { code: 'WAL_FRAME_TOO_LARGE', details: { field: 'data' } });
  }

  const frame = Buffer.alloc(WAL_HEADER_BYTES + length);
  frame.write(WAL_MAGIC, 0, 'ascii');
  frame[4] = WAL_VERSION;
  frame.writeBigUInt64BE(BigInt(lsn), 8);
  frame.writeUInt32BE(length, 16);
  frame.write(json, WAL_HEADER_BYTES, 'utf8');
  frame.writeUInt32BE(checksum(frame), 20);
  return frame;
}

function corrupt(reason, bytes = null) {
  return { status: 'corrupt', reason, bytes };
}

export function decodeFrame(buf, offset = 0) {
  const remaining = buf.subarray(offset);
  if (remaining.length < WAL_HEADER_BYTES) return { status: 'truncated', reason: 'SHORT_HEADER', bytes: null };
  if (remaining.toString('latin1', 0, 4) !== WAL_MAGIC) return corrupt('BAD_MAGIC');
  if (remaining[4] !== WAL_VERSION) return corrupt('BAD_VERSION');
  if (remaining[5] !== 0) return corrupt('BAD_FLAGS');
  if (remaining.readUInt16BE(6) !== 0) return corrupt('BAD_RESERVED');
  const lsn = Number(remaining.readBigUInt64BE(8));
  if (!Number.isSafeInteger(lsn) || lsn === 0) return corrupt('BAD_LSN');
  const length = remaining.readUInt32BE(16);
  if (length === 0 || length > WAL_MAX_PAYLOAD_BYTES) return corrupt('BAD_LENGTH');
  const bytes = WAL_HEADER_BYTES + length;
  if (bytes > remaining.length) return { status: 'truncated', reason: 'SHORT_PAYLOAD', bytes: null };
  if (checksum(remaining.subarray(0, bytes)) !== remaining.readUInt32BE(20)) return corrupt('BAD_CRC', bytes);

  let payload;
  try {
    payload = JSON.parse(utf8.decode(remaining.subarray(WAL_HEADER_BYTES, bytes)));
  } catch {
    return corrupt('BAD_JSON', bytes);
  }
  if (!isPlainObject(payload) || typeof payload.op !== 'string' || !Number.isSafeInteger(payload.at)
    || payload.at < 0 || !Object.hasOwn(payload, 'data')) {
    return corrupt('BAD_JSON', bytes);
  }
  const { op, at, data } = payload;
  return { status: 'ok', frame: { lsn, op, at, data }, bytes };
}

export function scanFrames(buf) {
  const frames = [];
  let endOffset = 0;
  while (endOffset < buf.length) {
    const decoded = decodeFrame(buf, endOffset);
    if (decoded.status !== 'ok') return { frames, endOffset, stop: { offset: endOffset, ...decoded } };
    frames.push({ ...decoded.frame, offset: endOffset, bytes: decoded.bytes });
    endOffset += decoded.bytes;
  }
  return { frames, endOffset, stop: null };
}
