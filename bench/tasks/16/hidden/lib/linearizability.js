// Wing-Gong (1993) exact linearizability checker with Lowe-style memoization of (linearized set, model state).
// A history entry is { id, op, call, ret, output, ok? }. An entry with ok === false or output === INDETERMINATE
// may either never take effect or take effect at any point in [call, +inf); its output is not checked.

export const INDETERMINATE = Symbol.for('raftkv.linearizability.indeterminate');

const DEFAULT_MAX_STEPS = 2_000_000;

function applySingle(map, sub) {
  if (sub.type === 'get') return map.has(sub.key) ? map.get(sub.key) : null;
  if (sub.type === 'put') {
    map.set(sub.key, sub.value);
    return true;
  }
  if (sub.type === 'del') {
    const existed = map.has(sub.key);
    map.delete(sub.key);
    return existed;
  }
  throw new TypeError(`unknown kv op type: ${sub.type}`);
}

function matchSingle(sub, actual, expected) {
  if (sub.type === 'put') return true;
  if (sub.type === 'get') return (expected === undefined ? null : expected) === actual;
  return expected === undefined || expected === actual;
}

function isReadOnly(op) {
  if (op.type === 'txn') return op.ops.every((sub) => sub.type === 'get');
  return op.type === 'get';
}

export const kvModel = {
  init: () => new Map(),
  step(state, op) {
    if (isReadOnly(op)) {
      const output = op.type === 'txn' ? op.ops.map((sub) => applySingle(state, sub)) : applySingle(state, op);
      return { state, output };
    }
    const next = new Map(state);
    const output = op.type === 'txn' ? op.ops.map((sub) => applySingle(next, sub)) : applySingle(next, op);
    return { state: next, output };
  },
  matches(op, actual, expected) {
    if (op.type !== 'txn') return matchSingle(op, actual, expected);
    if (expected === undefined) return true;
    const results = Array.isArray(expected) ? expected : expected?.results;
    if (!Array.isArray(results) || results.length !== op.ops.length) return false;
    return op.ops.every((sub, i) => matchSingle(sub, actual[i], results[i]));
  },
  hash(state) {
    return JSON.stringify([...state.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  },
  partition: (op) => (op.type === 'txn' ? op.ops.map((sub) => sub.key) : [op.key]),
  readOnly: isReadOnly,
};

function normalizeEntry(entry, index) {
  if (!entry || typeof entry !== 'object' || !entry.op || typeof entry.op !== 'object') {
    throw new TypeError(`history[${index}] must be an object with an op`);
  }
  if (!Number.isFinite(entry.call)) throw new TypeError(`history[${index}].call must be a finite number`);
  const indeterminate = entry.ok === false || entry.output === INDETERMINATE;
  if (!indeterminate && !(Number.isFinite(entry.ret) && entry.ret >= entry.call)) {
    throw new TypeError(`history[${index}].ret must be a finite number >= call`);
  }
  const ret = indeterminate ? Infinity : entry.ret;
  return { id: entry.id ?? index, op: entry.op, call: entry.call, ret, output: entry.output, indeterminate, index };
}

function partitionEntries(entries, model) {
  if (typeof model.partition !== 'function') return [entries];
  const parent = new Map();
  const find = (key) => {
    let root = key;
    while (parent.get(root) !== root) root = parent.get(root);
    parent.set(key, root);
    return root;
  };
  const keysOf = entries.map((entry) => model.partition(entry.op));
  for (const keys of keysOf) {
    for (const key of keys) if (!parent.has(key)) parent.set(key, key);
    for (const key of keys.slice(1)) parent.set(find(key), find(keys[0]));
  }
  const groups = new Map();
  entries.forEach((entry, i) => {
    const group = keysOf[i].length > 0 ? find(keysOf[i][0]) : Symbol('empty');
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(entry);
  });
  return [...groups.values()];
}

function makeFrame(entries, mask, state) {
  let minRet = Infinity;
  for (let i = 0; i < entries.length; i += 1) {
    if ((mask & entries[i].bit) === 0n && entries[i].ret < minRet) minRet = entries[i].ret;
  }
  return { mask, state, minRet, next: 0 };
}

function nextChild(frame, entries, model, memo, budget) {
  for (let i = frame.next; i < entries.length && entries[i].call <= frame.minRet; i += 1) {
    const entry = entries[i];
    if ((frame.mask & entry.bit) !== 0n) continue;
    budget.steps += 1;
    if (budget.steps > budget.maxSteps) return 'limit';
    const { state, output } = model.step(frame.state, entry.op);
    if (!entry.indeterminate && !model.matches(entry.op, output, entry.output)) continue;
    const mask = frame.mask | entry.bit;
    const key = `${mask.toString(36)}|${model.hash(state)}`;
    if (memo.has(key)) continue;
    memo.add(key);
    frame.next = i + 1;
    return makeFrame(entries, mask, state);
  }
  return null;
}

function searchGroup(group, model, budget) {
  const entries = [...group].sort((a, b) => a.call - b.call || a.index - b.index);
  let required = 0n;
  entries.forEach((entry, i) => {
    entry.bit = 1n << BigInt(i);
    if (!entry.indeterminate) required |= entry.bit;
  });
  const memo = new Set();
  const stack = [makeFrame(entries, 0n, model.init())];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if ((frame.mask & required) === required) return 'ok';
    const child = nextChild(frame, entries, model, memo, budget);
    if (child === 'limit') return 'limit';
    if (child) stack.push(child);
    else stack.pop();
  }
  return 'fail';
}

export function checkLinearizability(history, model = kvModel, { maxSteps = DEFAULT_MAX_STEPS } = {}) {
  if (!Array.isArray(history)) throw new TypeError('history must be an array');
  const readOnly = typeof model.readOnly === 'function' ? model.readOnly : () => false;
  const entries = history.map(normalizeEntry).filter((entry) => !(entry.indeterminate && readOnly(entry.op)));
  const budget = { steps: 0, maxSteps };
  for (const group of partitionEntries(entries, model)) {
    const result = searchGroup(group, model, budget);
    if (result === 'limit') return { ok: false, reason: 'step_limit', steps: budget.steps };
    if (result === 'fail') {
      return { ok: false, reason: 'not_linearizable', steps: budget.steps, ids: group.map((entry) => entry.id) };
    }
  }
  return { ok: true, steps: budget.steps };
}
