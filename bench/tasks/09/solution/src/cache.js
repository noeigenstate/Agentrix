// In-memory LRU cache with an entry limit, a byte budget, TTLs, statistics and snapshots.

export class CacheError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CacheError';
  }
}

const encoder = new TextEncoder();

function defaultSizeOf(value) {
  if (value instanceof Uint8Array) return value.byteLength;
  if (typeof value === 'string') return encoder.encode(value).length;
  if (typeof value === 'number' || typeof value === 'boolean') return 8;
  if (value === null || value === undefined) return 0;
  let text;
  try { text = typeof value === 'object' ? JSON.stringify(value) : undefined; } catch { text = undefined; }
  if (typeof text !== 'string') throw new CacheError('value cannot be measured');
  return encoder.encode(text).length;
}

const isLimit = value => value === Infinity || (Number.isSafeInteger(value) && value >= 1);
const isTtl = value => typeof value === 'number' && Number.isFinite(value) && value > 0;

function readOptions(options) {
  if (options === null || typeof options !== 'object') throw new TypeError('options must be an object');
  const { maxEntries = Infinity, maxBytes = Infinity, defaultTtlMs = null, touchOnGet = true, now = () => Date.now(), sizeOf } = options;
  if (typeof touchOnGet !== 'boolean') throw new TypeError('touchOnGet must be a boolean');
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  if (sizeOf !== undefined && typeof sizeOf !== 'function') throw new TypeError('sizeOf must be a function');
  if (!isLimit(maxEntries) || !isLimit(maxBytes)) throw new RangeError('maxEntries and maxBytes must be Infinity or a positive safe integer');
  if (defaultTtlMs !== null && !isTtl(defaultTtlMs)) throw new RangeError('defaultTtlMs must be null or a positive finite number');
  return { maxEntries, maxBytes, defaultTtlMs, touchOnGet, now, sizeOf };
}

function requireKey(key) {
  if (typeof key !== 'string') throw new TypeError('key must be a string');
  if (key === '') throw new CacheError('key must not be empty');
}

class Cache {
  #opts;
  #map = new Map(); // least recently used first
  #bytes = 0;
  #stats = { hits: 0, misses: 0, evictions: 0, expirations: 0 };

  constructor(options) {
    this.#opts = readOptions(options);
  }

  #measure(value) {
    if (!this.#opts.sizeOf) return defaultSizeOf(value);
    const size = this.#opts.sizeOf(value);
    if (!Number.isSafeInteger(size) || size < 0) throw new CacheError('sizeOf must return a non-negative safe integer');
    return size;
  }

  #expiresAt(options) {
    if (options === null || typeof options !== 'object') throw new TypeError('options must be an object');
    const ttl = options.ttlMs === undefined ? this.#opts.defaultTtlMs : options.ttlMs;
    if (ttl !== null && !isTtl(ttl)) throw new RangeError('ttlMs must be null or a positive finite number');
    return ttl === null ? null : this.#opts.now() + ttl;
  }

  #expired(entry) {
    return entry.expiresAt !== null && this.#opts.now() >= entry.expiresAt;
  }

  #remove(key) {
    this.#bytes -= this.#map.get(key).size;
    this.#map.delete(key);
  }

  #put(key, entry) {
    if (this.#map.has(key)) this.#remove(key);
    this.#map.set(key, entry);
    this.#bytes += entry.size;
  }

  // The live entry for key, or undefined; an expired entry is dropped and counted.
  #live(key) {
    const entry = this.#map.get(key);
    if (!entry) return undefined;
    if (!this.#expired(entry)) return entry;
    this.#remove(key);
    this.#stats.expirations += 1;
    return undefined;
  }

  #trim(counted) {
    while (this.#map.size > this.#opts.maxEntries || this.#bytes > this.#opts.maxBytes) {
      this.#remove(this.#map.keys().next().value);
      if (counted) this.#stats.evictions += 1;
    }
  }

  #touch(key, entry) {
    if (!this.#opts.touchOnGet) return;
    this.#map.delete(key);
    this.#map.set(key, entry);
  }

  set(key, value, options = {}) {
    requireKey(key);
    const expiresAt = this.#expiresAt(options);
    const size = this.#measure(value);
    if (size > this.#opts.maxBytes) throw new CacheError(`value of ${size} bytes exceeds maxBytes`);
    this.prune();
    this.#put(key, { value, size, expiresAt });
    this.#trim(true);
    return this;
  }

  get(key) {
    requireKey(key);
    const entry = this.#live(key);
    if (!entry) {
      this.#stats.misses += 1;
      return undefined;
    }
    this.#stats.hits += 1;
    this.#touch(key, entry);
    return entry.value;
  }

  peek(key) {
    requireKey(key);
    const entry = this.#map.get(key);
    return entry && !this.#expired(entry) ? entry.value : undefined;
  }

  has(key) {
    requireKey(key);
    return Boolean(this.#live(key));
  }

  delete(key) {
    requireKey(key);
    if (!this.#live(key)) return false;
    this.#remove(key);
    return true;
  }

  getOrSet(key, loader, options = {}) {
    requireKey(key);
    if (typeof loader !== 'function') throw new TypeError('loader must be a function');
    this.#expiresAt(options);
    const entry = this.#live(key);
    if (entry) {
      this.#stats.hits += 1;
      this.#touch(key, entry);
      return entry.value;
    }
    this.#stats.misses += 1;
    const value = loader();
    this.set(key, value, options);
    return value;
  }

  prune() {
    let removed = 0;
    for (const [key, entry] of [...this.#map]) {
      if (!this.#expired(entry)) continue;
      this.#remove(key);
      removed += 1;
    }
    this.#stats.expirations += removed;
    return removed;
  }

  clear() {
    this.#map.clear();
    this.#bytes = 0;
  }

  keys() {
    this.prune();
    return [...this.#map.keys()].reverse();
  }

  entries() {
    this.prune();
    return [...this.#map].reverse().map(([key, entry]) => [key, entry.value]);
  }

  stats() {
    return { size: this.#map.size, currentBytes: this.#bytes, ...this.#stats };
  }

  exportState() {
    this.prune();
    const entries = [...this.#map].reverse().map(([key, entry]) => ({ key, value: entry.value, expiresAt: entry.expiresAt }));
    return { exportedAt: this.#opts.now(), entries };
  }

  importState(snapshot) {
    const loaded = readSnapshot(snapshot, value => this.#measure(value), this.#opts.maxBytes);
    const now = this.#opts.now();
    this.clear();
    for (const item of loaded.reverse()) {
      if (item.expiresAt !== null && now >= item.expiresAt) continue;
      this.#put(item.key, item);
    }
    this.#trim(false);
  }
}

// Checks a whole snapshot before anything changes; returns its entries, most recently used first.
function readSnapshot(snapshot, measure, maxBytes) {
  if (snapshot === null || typeof snapshot !== 'object' || !Array.isArray(snapshot.entries)) throw new CacheError('invalid snapshot');
  const seen = new Set();
  return snapshot.entries.map(item => {
    if (item === null || typeof item !== 'object' || typeof item.key !== 'string' || item.key === '' || seen.has(item.key)) {
      throw new CacheError('invalid snapshot entry');
    }
    const { key, value, expiresAt } = item;
    if (expiresAt !== null && !(typeof expiresAt === 'number' && Number.isFinite(expiresAt))) throw new CacheError(`invalid expiresAt for ${key}`);
    const size = measure(value);
    if (size > maxBytes) throw new CacheError(`snapshot entry ${key} exceeds maxBytes`);
    seen.add(key);
    return { key, value, size, expiresAt };
  });
}

export function createCache(options = {}) {
  return new Cache(options);
}
