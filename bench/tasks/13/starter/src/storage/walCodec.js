// The 24-byte big-endian WAL frame: encode, decode and scan. Draft: nothing works yet.

export const WAL_MAGIC = 'CMWL';
export const WAL_VERSION = 1;
export const WAL_HEADER_BYTES = 24;
export const WAL_MAX_PAYLOAD_BYTES = 16777216;

export function encodeFrame({ lsn, op, at, data }) {
  throw new Error('not implemented');
}

export function decodeFrame(buf, offset = 0) {
  throw new Error('not implemented');
}

export function scanFrames(buf) {
  throw new Error('not implemented');
}
