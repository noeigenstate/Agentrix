import { ErrorCode, RaftKVError } from '../errors.js';
import { compareKeys, keyInRange } from '../util/encoding.js';

function checkKey(key) {
  if (typeof key !== 'string' || !key) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected a non-empty key');
}

function checkRange(startKey, endKey) {
  if (typeof startKey !== 'string' || (endKey !== null && typeof endKey !== 'string')) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid key range');
  }
}

export class KvEngine {
  #entries = new Map();

  get(key) {
    checkKey(key);
    return this.#entries.get(key) ?? null;
  }

  put(key, value) {
    checkKey(key);
    this.#entries.set(key, value);
  }

  del(key) {
    checkKey(key);
    return this.#entries.delete(key);
  }

  scan(startKey = '', endKey = null) {
    checkRange(startKey, endKey);
    return [...this.#entries]
      .filter(([key]) => keyInRange(key, startKey, endKey))
      .sort(([a], [b]) => compareKeys(a, b));
  }

  deleteRange(startKey = '', endKey = null) {
    checkRange(startKey, endKey);
    for (const key of this.#entries.keys()) {
      if (keyInRange(key, startKey, endKey)) this.#entries.delete(key);
    }
  }

  exportEntries(startKey, endKey) {
    return this.scan(startKey, endKey);
  }

  loadEntries(entries, { clear = false } = {}) {
    if (!Array.isArray(entries)) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected an array of entries');
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid entry');
      checkKey(entry[0]);
    }
    if (clear) this.#entries.clear();
    for (const [key, value] of entries) this.#entries.set(key, value);
  }

  size() {
    return this.#entries.size;
  }
}
