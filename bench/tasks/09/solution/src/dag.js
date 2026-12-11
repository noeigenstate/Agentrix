// Directed graphs with cycle detection, ordering, levels and critical-path scheduling.

export class DagError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DagError';
  }
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function requireId(id, name = 'id') {
  if (typeof id !== 'string') throw new TypeError(`${name} must be a string`);
}

function compareArrays(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) if (a[i] !== b[i]) return byText(a[i], b[i]);
  return a.length - b.length;
}

class Dag {
  #durations = new Map();
  #out = new Map();
  #into = new Map();

  #sortedOut(id) {
    return [...this.#out.get(id)].sort(byText);
  }

  #requireNode(id) {
    requireId(id);
    if (!this.#durations.has(id)) throw new DagError(`unknown node: ${id}`);
  }

  addNode(id, { duration = 0 } = {}) {
    requireId(id);
    if (id === '' || id.trim() !== id) throw new DagError(`invalid node id: ${JSON.stringify(id)}`);
    if (this.#durations.has(id)) throw new DagError(`duplicate node: ${id}`);
    if (typeof duration !== 'number') throw new TypeError('duration must be a number');
    if (!Number.isFinite(duration) || duration < 0) throw new RangeError(`invalid duration: ${duration}`);
    this.#durations.set(id, duration || 0);
    this.#out.set(id, new Set());
    this.#into.set(id, new Set());
  }

  addEdge(from, to) {
    requireId(from, 'from');
    requireId(to, 'to');
    if (!this.#durations.has(from) || !this.#durations.has(to)) throw new DagError(`unknown node in edge ${from} -> ${to}`);
    if (from === to) throw new DagError(`self-loop on ${from}`);
    this.#out.get(from).add(to);
    this.#into.get(to).add(from);
  }

  removeNode(id) {
    requireId(id);
    if (!this.#durations.has(id)) return false;
    for (const next of this.#out.get(id)) this.#into.get(next).delete(id);
    for (const prev of this.#into.get(id)) this.#out.get(prev).delete(id);
    this.#durations.delete(id);
    this.#out.delete(id);
    this.#into.delete(id);
    return true;
  }

  removeEdge(from, to) {
    requireId(from, 'from');
    requireId(to, 'to');
    if (!this.#out.get(from)?.has(to)) return false;
    this.#out.get(from).delete(to);
    this.#into.get(to).delete(from);
    return true;
  }

  hasNode(id) {
    requireId(id);
    return this.#durations.has(id);
  }

  hasEdge(from, to) {
    requireId(from, 'from');
    requireId(to, 'to');
    return Boolean(this.#out.get(from)?.has(to));
  }

  nodes() {
    return [...this.#durations.keys()].sort(byText);
  }

  edges() {
    return this.nodes().flatMap(from => this.#sortedOut(from).map(to => [from, to]));
  }

  findCycle() {
    const state = new Map();
    const stack = [];
    const visit = id => {
      state.set(id, 1);
      stack.push(id);
      for (const next of this.#sortedOut(id)) {
        if (state.get(next) === 1) return stack.slice(stack.indexOf(next));
        if (!state.has(next)) {
          const found = visit(next);
          if (found) return found;
        }
      }
      stack.pop();
      state.set(id, 2);
      return null;
    };
    for (const id of this.nodes()) {
      const cycle = state.has(id) ? null : visit(id);
      if (!cycle) continue;
      const start = cycle.indexOf([...cycle].sort(byText)[0]);
      const rotated = [...cycle.slice(start), ...cycle.slice(0, start)];
      return [...rotated, rotated[0]];
    }
    return null;
  }

  topologicalSort() {
    const cycle = this.findCycle();
    if (cycle) throw new DagError(`graph has a cycle: ${cycle.join(' -> ')}`);
    const indegree = new Map([...this.#durations.keys()].map(id => [id, this.#into.get(id).size]));
    const ready = this.nodes().filter(id => indegree.get(id) === 0);
    const order = [];
    while (ready.length) {
      ready.sort(byText);
      const id = ready.shift();
      order.push(id);
      for (const next of this.#out.get(id)) {
        indegree.set(next, indegree.get(next) - 1);
        if (indegree.get(next) === 0) ready.push(next);
      }
    }
    return order;
  }

  parallelLevels() {
    const order = this.topologicalSort();
    const level = new Map();
    for (const id of order) level.set(id, Math.max(-1, ...[...this.#into.get(id)].map(prev => level.get(prev))) + 1);
    const levels = [];
    for (const id of order) (levels[level.get(id)] ||= []).push(id);
    return levels.map(row => row.sort(byText));
  }

  #reach(id, edges) {
    this.#requireNode(id);
    const seen = new Set();
    const queue = [id];
    while (queue.length) {
      for (const next of edges.get(queue.shift())) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    seen.delete(id);
    return [...seen].sort(byText);
  }

  ancestors(id) {
    return this.#reach(id, this.#into);
  }

  descendants(id) {
    return this.#reach(id, this.#out);
  }

  // Forward and backward passes; the path is the smallest node list along zero-slack edges from a start to an end.
  criticalPath() {
    const order = this.topologicalSort();
    if (!order.length) return { duration: 0, path: [], schedule: {} };
    const into = this.#into;
    const out = this.#out;
    const durations = this.#durations;
    const es = new Map();
    const ef = new Map();
    for (const id of order) {
      es.set(id, Math.max(0, ...[...into.get(id)].map(prev => ef.get(prev))));
      ef.set(id, es.get(id) + durations.get(id));
    }
    const total = Math.max(...ef.values());
    const ls = new Map();
    const lf = new Map();
    for (const id of [...order].reverse()) {
      lf.set(id, Math.min(total, ...[...out.get(id)].map(next => ls.get(next))));
      ls.set(id, lf.get(id) - durations.get(id));
    }
    const slack = id => (ls.get(id) - es.get(id)) || 0;
    const schedule = Object.fromEntries(order.map(id => [id, {
      duration: durations.get(id), es: es.get(id), ef: ef.get(id), ls: ls.get(id), lf: lf.get(id), slack: slack(id), critical: slack(id) === 0,
    }]));
    const paths = [];
    const walk = (id, trail) => {
      if (!out.get(id).size) {
        if (ef.get(id) === total) paths.push(trail);
        return;
      }
      for (const next of out.get(id)) if (ef.get(id) === es.get(next) && slack(next) === 0) walk(next, [...trail, next]);
    };
    for (const id of order) if (!into.get(id).size && es.get(id) === 0 && slack(id) === 0) walk(id, [id]);
    paths.sort(compareArrays);
    return { duration: total, path: paths[0] || [], schedule };
  }
}

export function createDag() {
  return new Dag();
}
