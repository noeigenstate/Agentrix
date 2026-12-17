// Aggregate and window function evaluation over already-filtered row records.
import { VaultError } from './errors.js';
import {
  NULL_VAL, intVal, realVal, evalExpr, compareValues, compareSort, valueKeyString, isTruthy,
} from './expr.js';

const AGGREGATE_NAMES = new Set(['count', 'sum', 'avg', 'min', 'max']);
const WINDOW_ONLY_NAMES = new Set(['row_number', 'rank', 'dense_rank', 'lag', 'lead']);
const WINDOW_AGGREGATES = new Set(['count', 'sum', 'avg']);
const MAX_INT = 2n ** 53n - 1n;

function fail(code, message) {
  throw new VaultError(code, message);
}

export const isAggregateName = (name) => AGGREGATE_NAMES.has(name);
export const isWindowOnlyName = (name) => WINDOW_ONLY_NAMES.has(name);

function windowExprs(over) {
  const offsets = over.frame ? [over.frame.start.offset, over.frame.end.offset] : [];
  return [...over.partitionBy, ...over.orderBy.map((item) => item.expr), ...offsets.filter(Boolean)];
}

// Child expressions of an expression node; subquery ASTs are never entered.
export function exprChildren(node) {
  switch (node.type) {
    case 'unary': return [node.operand];
    case 'binary': case 'isDistinct': return [node.left, node.right];
    case 'isNull': case 'cast': return [node.expr];
    case 'in': return [node.expr, ...(node.list ?? [])];
    case 'between': return [node.expr, node.low, node.high];
    case 'like': return [node.expr, node.pattern, node.escape].filter(Boolean);
    case 'case': return [node.operand, ...node.whens.flatMap((w) => [w.when, w.then]), node.elseExpr].filter(Boolean);
    case 'call': return [...node.args, ...(node.over ? windowExprs(node.over) : [])];
    default: return [];
  }
}

const isAggregateCall = (node) => node.type === 'call' && !node.over && isAggregateName(node.name);
const isWindowCall = (node) => node.type === 'call' && Boolean(node.over);

function collect(node, match, out) {
  if (match(node)) out.push(node);
  else for (const child of exprChildren(node)) collect(child, match, out);
  return out;
}

export const collectAggregates = (node) => collect(node, isAggregateCall, []);
export const collectWindows = (node) => collect(node, isWindowCall, []);
export const containsAggregate = (node) => collectAggregates(node).length > 0;
export const containsWindow = (node) => collectWindows(node).length > 0;

function checkAggregateArgs(node) {
  const ok = node.star ? node.name === 'count' && node.args.length === 0 && !node.distinct : node.args.length === 1;
  if (!ok) fail('INVALID_ARGUMENT', `Wrong arguments for ${node.name}()`);
}

function numericSum(values, name) {
  let big = 0n;
  let real = 0;
  let hasReal = false;
  for (const v of values) {
    if (v.type === 'INTEGER') big += BigInt(v.value);
    else if (v.type === 'REAL') hasReal = true;
    else fail('TYPE_ERROR', `${name.toUpperCase()} requires a number but got ${v.type}`);
  }
  if (hasReal) for (const v of values) real += v.value;
  return { big, real, hasReal };
}

// Folds the non-NULL argument values of one aggregate; `rowCount` serves COUNT(*).
function foldAggregate(name, values, rowCount) {
  if (name === 'count') return intVal(values === null ? rowCount : values.length);
  if (values.length === 0) return NULL_VAL;
  if (name === 'min' || name === 'max') {
    const sign = name === 'min' ? -1 : 1;
    return values.reduce((best, v) => (Math.sign(compareValues(v, best)) === sign ? v : best));
  }
  const { big, real, hasReal } = numericSum(values, name);
  if (name === 'avg') return realVal(hasReal ? real / values.length : Number(big) / values.length);
  if (hasReal) return realVal(real);
  if (big > MAX_INT || big < -MAX_INT) fail('NUMERIC_OVERFLOW', 'SUM is out of INTEGER range');
  return intVal(Number(big));
}

function distinctValues(values) {
  const seen = new Set();
  return values.filter((v) => !seen.has(valueKeyString(v)) && seen.add(valueKeyString(v)));
}

function aggregateGroup(node, scopes, argCtx) {
  checkAggregateArgs(node);
  if (node.star) return foldAggregate('count', null, scopes.length);
  const values = scopes.map((scope) => evalExpr(node.args[0], scope, argCtx)).filter((v) => v.type !== 'NULL');
  return foldAggregate(node.name, node.distinct ? distinctValues(values) : values, scopes.length);
}

function tupleKey(exprs, scope, ctx) {
  return JSON.stringify(exprs.map((e) => valueKeyString(evalExpr(e, scope, ctx))));
}

function splitGroups(rows, groupByExprs, makeScope, ctx) {
  const groups = new Map();
  for (const row of rows) {
    const scope = makeScope(row);
    const key = tupleKey(groupByExprs, scope, ctx);
    if (!groups.has(key)) groups.set(key, { rows: [], scopes: [] });
    groups.get(key).rows.push(row);
    groups.get(key).scopes.push(scope);
  }
  return [...groups.values()];
}

function aggregateLookup(aggMap) {
  return (node) => (aggMap.has(node) ? aggMap.get(node) : fail('SYNTAX_ERROR', `${node.name}() is not allowed here`));
}

export function evaluateGroups({ rows, groupByExprs, havingExpr, aggNodes, makeScope, ctx }) {
  const argCtx = { ...ctx, evalAggOrWin: null };
  const emptyGroups = groupByExprs.length === 0 && aggNodes.length > 0 ? [{ rows: [], scopes: [] }] : [];
  const groups = rows.length === 0 ? emptyGroups : splitGroups(rows, groupByExprs, makeScope, argCtx);
  const result = [];
  for (const group of groups) {
    const aggMap = new Map();
    for (const node of aggNodes) if (!aggMap.has(node)) aggMap.set(node, aggregateGroup(node, group.scopes, argCtx));
    const sampleRow = group.rows.length > 0 ? group.rows[0] : null;
    if (havingExpr) {
      const passed = isTruthy(evalExpr(havingExpr, makeScope(sampleRow), { ...ctx, evalAggOrWin: aggregateLookup(aggMap) }));
      if (!passed) continue;
    }
    result.push({ rows: group.rows, sampleRow, aggMap });
  }
  return result;
}

function nonNegativeInt(tv, what) {
  if (tv.type !== 'INTEGER' || tv.value < 0) fail('INVALID_ARGUMENT', `${what} must be a non-negative INTEGER`);
  return tv.value;
}

function orderKeysEqual(a, b) {
  return a.every((v, i) => compareSort(v, b[i]) === 0);
}

function sortPartition(positions, orderBy) {
  const flags = orderBy.map((item) => {
    const desc = item.direction === 'desc';
    return { desc, nullsFirst: item.nulls === null || item.nulls === undefined ? desc : item.nulls === 'first' };
  });
  return positions.slice().sort((a, b) => {
    for (let i = 0; i < flags.length; i += 1) {
      const c = compareSort(a.keys[i], b.keys[i], flags[i].desc, flags[i].nullsFirst);
      if (c !== 0) return c;
    }
    return 0;
  });
}

function partitionsOf(over, scopes, ctx) {
  const parts = new Map();
  scopes.forEach((scope, index) => {
    const key = tupleKey(over.partitionBy, scope, ctx);
    const keys = over.orderBy.map((item) => evalExpr(item.expr, scope, ctx));
    if (!parts.has(key)) parts.set(key, []);
    parts.get(key).push({ index, keys });
  });
  return [...parts.values()].map((part) => sortPartition(part, over.orderBy));
}

function boundIndex(bound, i, last, scope, ctx) {
  switch (bound.kind) {
    case 'unboundedPreceding': return 0;
    case 'unboundedFollowing': return last;
    case 'currentRow': return i;
    case 'preceding': return i - nonNegativeInt(evalExpr(bound.offset, scope, ctx), 'PRECEDING offset');
    default: return i + nonNegativeInt(evalExpr(bound.offset, scope, ctx), 'FOLLOWING offset');
  }
}

function frameOf(over, i, last, scope, ctx) {
  if (!over.frame) return over.orderBy.length > 0 ? [0, i] : [0, last];
  const start = boundIndex(over.frame.start, i, last, scope, ctx);
  const end = boundIndex(over.frame.end, i, last, scope, ctx);
  return [Math.max(start, 0), Math.min(end, last)];
}

function checkWindowArgs(node) {
  const n = node.args.length;
  const ranking = node.name === 'row_number' || node.name === 'rank' || node.name === 'dense_rank';
  let ok = !node.distinct && (WINDOW_AGGREGATES.has(node.name) || isWindowOnlyName(node.name));
  if (ranking) ok &&= n === 0 && !node.star;
  else if (node.name === 'lag' || node.name === 'lead') ok &&= n >= 1 && n <= 3 && !node.star;
  else if (WINDOW_AGGREGATES.has(node.name)) ok &&= node.star ? node.name === 'count' && n === 0 : n === 1;
  if (!ok) fail('INVALID_ARGUMENT', `Wrong arguments for window function ${node.name}()`);
}

function rankingValues(name, part) {
  const out = [];
  let rank = 0;
  let dense = 0;
  part.forEach((pos, i) => {
    const peer = i > 0 && orderKeysEqual(part[i - 1].keys, pos.keys);
    if (!peer) {
      rank = i + 1;
      dense += 1;
    }
    out.push(intVal(name === 'row_number' ? i + 1 : name === 'rank' ? rank : dense));
  });
  return out;
}

function shiftValues(node, part, scopes, ctx) {
  const dir = node.name === 'lag' ? -1 : 1;
  return part.map((pos, i) => {
    const scope = scopes[pos.index];
    const offset = node.args[1] ? nonNegativeInt(evalExpr(node.args[1], scope, ctx), `${node.name.toUpperCase()} offset`) : 1;
    const target = part[i + dir * offset];
    if (target) return evalExpr(node.args[0], scopes[target.index], ctx);
    return node.args[2] ? evalExpr(node.args[2], scope, ctx) : NULL_VAL;
  });
}

function frameAggregateValues(node, over, part, scopes, ctx) {
  const args = node.star ? null : part.map((pos) => evalExpr(node.args[0], scopes[pos.index], ctx));
  const last = part.length - 1;
  return part.map((pos, i) => {
    const [lo, hi] = frameOf(over, i, last, scopes[pos.index], ctx);
    const size = Math.max(hi - lo + 1, 0);
    const values = args === null ? null : args.slice(lo, lo + size).filter((v) => v.type !== 'NULL');
    return foldAggregate(node.name, values, size);
  });
}

function partitionValues(node, part, scopes, ctx) {
  if (node.name === 'lag' || node.name === 'lead') return shiftValues(node, part, scopes, ctx);
  if (isWindowOnlyName(node.name)) return rankingValues(node.name, part);
  return frameAggregateValues(node, node.over, part, scopes, ctx);
}

export function evaluateWindows({ records, windowNodes, makeScope, ctx }) {
  const scopes = records.map((record) => makeScope(record));
  const results = records.map(() => new Map());
  for (const node of windowNodes) {
    checkWindowArgs(node);
    for (const part of partitionsOf(node.over, scopes, ctx)) {
      const values = partitionValues(node, part, scopes, ctx);
      part.forEach((pos, i) => results[pos.index].set(node, values[i]));
    }
  }
  return results;
}
