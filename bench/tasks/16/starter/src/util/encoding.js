import { ErrorCode, RaftKVError } from '../errors.js';
import { crc32 } from './crc32.js';

const utf8 = new TextDecoder('utf-8', { fatal: true });

export function compareKeys(a, b) {
  if ((a !== null && typeof a !== 'string') || (b !== null && typeof b !== 'string')) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid key boundary');
  }
  if (a === b) return 0;
  if (a === null) return 1;
  return b === null || a < b ? -1 : 1;
}

export function keyInRange(key, startKey, endKey) {
  return typeof key === 'string' && key.length > 0 && compareKeys(startKey, key) <= 0 && compareKeys(key, endKey) < 0;
}

function asBuffer(buf) {
  if (!(buf instanceof Uint8Array)) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected a byte array');
  }
  return Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function encodeFrame(payloadBuf) {
  const payload = asBuffer(payloadBuf);
  if (payload.length > 0xffffffff) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Frame too large');
  }
  const frame = Buffer.allocUnsafe(8 + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  frame.writeUInt32BE(crc32(payload), 4);
  payload.copy(frame, 8);
  return frame;
}

export function decodeFrame(buf, offset = 0) {
  const bytes = asBuffer(buf);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid frame offset');
  }
  if (bytes.length - offset < 8) return null;
  const nextOffset = offset + 8 + bytes.readUInt32BE(offset);
  if (nextOffset > bytes.length) return null;
  const payload = bytes.subarray(offset + 8, nextOffset);
  if (crc32(payload) !== bytes.readUInt32BE(offset + 4)) {
    throw new RaftKVError(ErrorCode.IO_ERROR, 'Frame checksum mismatch', { offset });
  }
  return { payload, nextOffset };
}

export function encodeJson(obj) {
  try {
    return Buffer.from(JSON.stringify(obj), 'utf8');
  } catch {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Cannot encode JSON');
  }
}

export function decodeJson(buf) {
  const bytes = asBuffer(buf);
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch {
    throw new RaftKVError(ErrorCode.IO_ERROR, 'Invalid UTF-8 JSON');
  }
}
