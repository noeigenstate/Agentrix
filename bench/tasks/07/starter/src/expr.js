// Expressions over numbers and booleans, and a sheet of named cells. Draft: nothing works yet.

export class ExprError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ExprError';
  }
}

export function compile(source) {
  throw new Error('not implemented');
}

export function evaluate(source, vars = {}) {
  throw new Error('not implemented');
}

export function extractVars(source) {
  throw new Error('not implemented');
}

export function evaluateSheet(cells, baseVars = {}) {
  throw new Error('not implemented');
}
