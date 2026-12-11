// In-memory LRU cache with a byte budget and TTLs. Draft: nothing works yet.

export class CacheError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CacheError';
  }
}

export function createCache(options = {}) {
  throw new Error('not implemented');
}
