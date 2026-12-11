// Task graphs: ordering, levels and critical path. Draft: nothing works yet.

export class DagError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DagError';
  }
}

export function createDag() {
  throw new Error('not implemented');
}
