import { ValidationError } from '../core/errors.js';
import {
  isPlainObject, validateIntInRange, validateMicros, validateNodeId, validateNonEmptyString, validateWorkflowId,
} from '../core/validators.js';

function invalid(field, code, details) {
  throw new ValidationError(`Invalid ${field}`, { code, details: { field, ...details } });
}

function normalizeNode(node) {
  if (!isPlainObject(node)) invalid('nodes');
  const id = validateNodeId(node.id);
  const {
    handler, deps = [], params = {}, timeoutMs = 30000, maxRetries = 0,
    backoffBaseMs = 1000, backoffFactor = 2, maxBackoffMs = 60000, pricing = {},
  } = node;
  if (typeof handler !== 'string' || !/^[a-z][a-z0-9_.-]{0,63}$/.test(handler)) invalid('handler');
  if (!Array.isArray(deps)) invalid('deps');
  const dependencies = Array.from(deps, dep => {
    if (typeof dep !== 'string') invalid('deps');
    return dep.trim();
  });
  if (!isPlainObject(params)) invalid('params');
  validateIntInRange(timeoutMs, 'timeoutMs', 1, 3600000);
  validateIntInRange(maxRetries, 'maxRetries', 0, 10);
  validateIntInRange(backoffBaseMs, 'backoffBaseMs', 0, 3600000);
  validateIntInRange(backoffFactor, 'backoffFactor', 1, 10);
  validateIntInRange(maxBackoffMs, 'maxBackoffMs', backoffBaseMs, 86400000);
  if (!isPlainObject(pricing)) invalid('pricing');
  const { baseMicros = 0, retryMicros = 0, perSecMicros = 0 } = pricing;
  validateMicros(baseMicros, 'pricing.baseMicros');
  validateMicros(retryMicros, 'pricing.retryMicros');
  validateMicros(perSecMicros, 'pricing.perSecMicros');
  return {
    id, deps: dependencies, handler, params, timeoutMs, maxRetries, backoffBaseMs, backoffFactor, maxBackoffMs,
    pricing: { baseMicros, retryMicros, perSecMicros },
  };
}

function childrenById(nodes) {
  const children = new Map();
  for (const { id } of nodes) {
    if (children.has(id)) invalid('nodeId', 'DAG_DUPLICATE_NODE', { nodeId: id });
    children.set(id, []);
  }
  for (const { id, deps } of nodes) {
    const seen = new Set();
    for (const dep of deps) {
      if (seen.has(dep)) invalid('deps', 'DAG_DUPLICATE_DEP', { nodeId: id, dep });
      if (!children.has(dep)) invalid('deps', 'DAG_UNKNOWN_DEP', { nodeId: id, dep });
      seen.add(dep);
      children.get(dep).push(id);
    }
  }
  return children;
}

function reportCycle(nodes, remaining) {
  const path = [];
  const deps = new Map(nodes.map(node => [node.id, node.deps]));
  let id = [...remaining.keys()].sort()[0];
  while (!path.includes(id)) {
    path.push(id);
    id = deps.get(id).filter(dep => remaining.has(dep)).sort()[0];
  }
  invalid('nodes', 'DAG_CYCLE', { cycle: [...path.slice(path.indexOf(id)), id] });
}

export function topoSort(nodes) {
  const children = childrenById(nodes);
  const remaining = new Map(nodes.map(node => [node.id, node.deps.length]));
  const ids = [...remaining.keys()].sort();
  const order = [];
  while (remaining.size) {
    const id = ids.find(key => remaining.get(key) === 0);
    if (id === undefined) reportCycle(nodes, remaining);
    order.push(id);
    remaining.delete(id);
    for (const child of children.get(id)) remaining.set(child, remaining.get(child) - 1);
  }
  return order;
}

function reachable(edges, id) {
  const seen = new Set([id]);
  for (const current of seen) {
    for (const next of edges.get(current) ?? []) seen.add(next);
  }
  seen.delete(id);
  return [...seen].sort();
}

export function ancestors(nodes, id) {
  return reachable(new Map(nodes.map(node => [node.id, node.deps])), id);
}

export function descendants(nodes, id) {
  return reachable(childrenById(nodes), id);
}

function mapParams(value, visit) {
  if (typeof value === 'string') return visit(value);
  if (Array.isArray(value)) return value.map(item => mapParams(item, visit));
  if (!isPlainObject(value)) return value && typeof value === 'object' ? structuredClone(value) : value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapParams(item, visit)]));
}

export function validateWorkflowSpec(spec) {
  if (!isPlainObject(spec)) invalid('spec');
  const workflowId = validateWorkflowId(spec.workflowId);
  const { name = workflowId, onFailure = 'FAIL_RUN' } = spec;
  const title = validateNonEmptyString(name, 'name', 100);
  if (!['FAIL_RUN', 'SKIP_DOWNSTREAM'].includes(onFailure)) invalid('onFailure');
  if (!Array.isArray(spec.nodes) || spec.nodes.length < 1 || spec.nodes.length > 100) invalid('nodes');
  const nodes = Array.from(spec.nodes, normalizeNode);
  // Validate in original dependency order before sorting for storage.
  const topoOrder = topoSort(nodes);
  for (const node of nodes) {
    node.deps.sort();
    const allowed = new Set(ancestors(nodes, node.id));
    node.params = mapParams(node.params, ref => {
      if (ref.startsWith('$nodes.') && !allowed.has(ref.split('.')[1])) {
        invalid('params', 'TEMPLATE_INVALID_REF', { nodeId: node.id, ref });
      }
      return ref;
    });
  }
  return { workflowId, name: title, onFailure, nodes, topoOrder };
}

export function resolveParams(params, { input, outputs }) {
  return mapParams(params, ref => {
    if (ref !== '$input' && !ref.startsWith('$input.') && !ref.startsWith('$nodes.')) return ref;
    const [root, ...path] = ref.split('.');
    let value = root === '$input' ? input : outputs;
    for (const part of path) {
      if (!part || value === null || typeof value !== 'object' || !Object.hasOwn(value, part)
          || (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(part))) {
        invalid('params', 'TEMPLATE_UNRESOLVED', { ref });
      }
      value = value[part];
    }
    return structuredClone(value);
  });
}

export function billedSeconds(ms) {
  return Number((BigInt(ms) + 999n) / 1000n);
}

export function computeAttemptCost(node, attempt, billedMs) {
  const { baseMicros, retryMicros, perSecMicros } = node.pricing;
  const fixed = attempt === 1 ? baseMicros : retryMicros;
  return validateMicros(fixed + billedSeconds(billedMs) * perSecMicros, 'costMicros');
}

export function computeNodeMaxCost(node) {
  const { baseMicros, retryMicros, perSecMicros } = node.pricing;
  const seconds = (1 + node.maxRetries) * billedSeconds(node.timeoutMs);
  return validateMicros(baseMicros + node.maxRetries * retryMicros + seconds * perSecMicros, 'heldMicros');
}

export function computeBackoffMs(node, attempts) {
  return Math.min(node.maxBackoffMs, node.backoffBaseMs * node.backoffFactor ** (attempts - 1));
}
