// An HTTP path router with reverse URLs. Draft: nothing works yet.

export class RouterError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RouterError';
  }
}

export function createRouter({ caseSensitive = false, trailingSlash = 'ignore' } = {}) {
  throw new Error('not implemented');
}
