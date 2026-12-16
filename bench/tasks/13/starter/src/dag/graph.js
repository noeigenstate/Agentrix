// Workflow spec validation, topological order, parameter templates and cost formulas. Draft: nothing works yet.

export function validateWorkflowSpec(spec) {
  throw new Error('not implemented');
}

export function topoSort(nodes) {
  throw new Error('not implemented');
}

export function ancestors(nodes, id) {
  throw new Error('not implemented');
}

export function descendants(nodes, id) {
  throw new Error('not implemented');
}

export function resolveParams(params, { input, outputs }) {
  throw new Error('not implemented');
}

export function billedSeconds(ms) {
  throw new Error('not implemented');
}

export function computeAttemptCost(node, attempt, billedMs) {
  throw new Error('not implemented');
}

export function computeNodeMaxCost(node) {
  throw new Error('not implemented');
}

export function computeBackoffMs(node, attempts) {
  throw new Error('not implemented');
}
