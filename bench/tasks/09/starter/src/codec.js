// Binary encodings and checksummed TLV frames. Draft: nothing works yet.

export class CodecError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CodecError';
  }
}

export function encodeBase32(bytes, options = {}) {
  throw new Error('not implemented');
}

export function decodeBase32(str, options = {}) {
  throw new Error('not implemented');
}

export function encodeBase64Url(bytes) {
  throw new Error('not implemented');
}

export function decodeBase64Url(str) {
  throw new Error('not implemented');
}

export function encodeVarint(value) {
  throw new Error('not implemented');
}

export function decodeVarint(bytes, offset = 0) {
  throw new Error('not implemented');
}

export function crc32(bytes) {
  throw new Error('not implemented');
}

export function encodeTlvFrame(records) {
  throw new Error('not implemented');
}

export function decodeTlvFrame(bytes) {
  throw new Error('not implemented');
}
