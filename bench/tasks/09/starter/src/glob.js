// Glob patterns and include/exclude rules over paths. Draft: nothing works yet.

export class GlobError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GlobError';
  }
}

export function expandBraces(pattern) {
  throw new Error('not implemented');
}

export function compileGlob(pattern, options = {}) {
  throw new Error('not implemented');
}

export function matchGlob(pattern, filePath, options = {}) {
  throw new Error('not implemented');
}

export function filterPaths(paths, rules, options = {}) {
  throw new Error('not implemented');
}
