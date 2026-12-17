// Access-path planning: turns the WHERE conjuncts on one table into a rowid lookup, an index range or a full scan.
// The plan is only a superset of the matching rows; the executor still filters every row with the full WHERE.
import { NULL_VAL, evalExpr, compareValues } from './expr.js';
import { encodeKey } from './codec.js';
import { exprChildren, containsAggregate, containsWindow } from './agg-window.js';

const FLIP = { '=': '=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
const LOWER_OPS = new Set(['>', '>=']);
const UPPER_OPS = new Set(['<', '<=']);
const EMPTY = Object.freeze({ kind: 'empty' });
const TABLE_SCAN = Object.freeze({ kind: 'tableScan' });

export function nextPrefix(u8) {
  let i = u8.length - 1;
  while (i >= 0 && u8[i] === 0xff) i -= 1;
  if (i < 0) return null;
  const out = u8.slice(0, i + 1);
  out[i] += 1;
  return out;
}

export function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function buildPrefixRange(keyBytes) {
  return { startKey: keyBytes, startInc: true, endKey: nextPrefix(keyBytes), endInc: false };
}

export function buildEqualityRange(typedVals) {
  return buildPrefixRange(encodeKey(typedVals));
}

const hasSubquery = (node) => Boolean(node.query);

// True when the expression may read a column of the inner table; subqueries count as inner references.
export function hasInnerColumnRef(node, innerQualifiers, innerColSet) {
  if (node.type === 'column') return node.table ? innerQualifiers.includes(node.table) : innerColSet.has(node.name);
  if (hasSubquery(node)) return true;
  return exprChildren(node).some((child) => hasInnerColumnRef(child, innerQualifiers, innerColSet));
}

function conjuncts(node, out = []) {
  if (node.type === 'binary' && node.op === 'and') {
    conjuncts(node.left, out);
    conjuncts(node.right, out);
  } else out.push(node);
  return out;
}

function innerColumn(node, info) {
  if (node.type !== 'column' || !info.colSet.has(node.name)) return null;
  if (node.table && !info.qualifiers.includes(node.table)) return null;
  return node.name;
}

function isOuterOnly(node, info) {
  return !hasInnerColumnRef(node, info.qualifiers, info.colSet) && !containsAggregate(node) && !containsWindow(node);
}

// Each term is { col, op, exprs } with op '=', '<', '<=', '>', '>=', 'in' or 'isNull'.
function termsOf(node, info) {
  if (node.type === 'binary' && FLIP[node.op]) {
    const left = innerColumn(node.left, info);
    if (left && isOuterOnly(node.right, info)) return [{ col: left, op: node.op, exprs: [node.right] }];
    const right = innerColumn(node.right, info);
    if (right && isOuterOnly(node.left, info)) return [{ col: right, op: FLIP[node.op], exprs: [node.left] }];
    return [];
  }
  const col = node.type === 'binary' || node.not ? null : innerColumn(node.expr ?? {}, info);
  if (!col) return [];
  if (node.type === 'isNull') return [{ col, op: 'isNull', exprs: [] }];
  if (node.type === 'between' && isOuterOnly(node.low, info) && isOuterOnly(node.high, info)) {
    return [{ col, op: '>=', exprs: [node.low] }, { col, op: '<=', exprs: [node.high] }];
  }
  if (node.type === 'in' && node.list && node.list.every((e) => isOuterOnly(e, info))) return [{ col, op: 'in', exprs: node.list }];
  return [];
}

function typeFits(column, tv) {
  const numeric = (t) => t === 'INTEGER' || t === 'REAL';
  const type = column.type ?? column.dataType;
  return tv.type === type || (numeric(tv.type) && numeric(type));
}

// Evaluates a term's right side; returns null to drop the term, or 'empty' when it can never be TRUE.
function evaluateTerm(term, column, outerScope, ctx) {
  if (term.op === 'isNull') return { ...term, values: [NULL_VAL] };
  let values;
  try {
    values = term.exprs.map((e) => evalExpr(e, outerScope, ctx));
  } catch {
    return null;
  }
  const nonNull = values.filter((v) => v.type !== 'NULL');
  if (nonNull.length === 0) return 'empty';
  if (!nonNull.every((v) => typeFits(column, v))) return null;
  return { ...term, values: term.op === 'in' ? nonNull : values };
}

function tighter(a, b, lower) {
  if (!a) return b;
  const c = compareValues(b.value, a.value);
  if (c !== 0) return (c > 0) === lower ? b : a;
  return a.op.length === 1 ? a : b;
}

function addTerm(bounds, term) {
  const entry = bounds.get(term.col) ?? { eq: null, isNull: false, inList: null, lower: null, upper: null };
  bounds.set(term.col, entry);
  if (term.op === 'isNull') entry.isNull = true;
  else if (term.op === 'in') entry.inList ??= term.values;
  else if (term.op === '=') entry.eq ??= term.values[0];
  else if (LOWER_OPS.has(term.op)) entry.lower = tighter(entry.lower, { op: term.op, value: term.values[0] }, true);
  else entry.upper = tighter(entry.upper, { op: term.op, value: term.values[0] }, false);
}

function collectBounds(table, info, whereAst, outerScope, ctx) {
  const bounds = new Map();
  const columns = new Map(table.columns.map((c) => [c.name, c]));
  for (const node of whereAst ? conjuncts(whereAst) : []) {
    for (const term of termsOf(node, info)) {
      const evaluated = evaluateTerm(term, columns.get(term.col), outerScope, ctx);
      if (evaluated === 'empty') return null;
      if (evaluated) addTerm(bounds, evaluated);
    }
  }
  return bounds;
}

function exactRowid(tv) {
  return Number.isSafeInteger(tv.value) ? tv.value : null;
}

function lowerRowid(bound) {
  if (!bound) return { startRowid: null, startInc: true };
  const v = bound.value.value;
  if (v < Number.MIN_SAFE_INTEGER) return { startRowid: null, startInc: true };
  if (v > Number.MAX_SAFE_INTEGER) return null;
  if (Number.isInteger(v)) return { startRowid: v, startInc: bound.op === '>=' };
  return { startRowid: Math.ceil(v), startInc: true };
}

function upperRowid(bound) {
  if (!bound) return { endRowid: null, endInc: true };
  const v = bound.value.value;
  if (v > Number.MAX_SAFE_INTEGER) return { endRowid: null, endInc: true };
  if (v < Number.MIN_SAFE_INTEGER) return null;
  if (Number.isInteger(v)) return { endRowid: v, endInc: bound.op === '<=' };
  return { endRowid: Math.floor(v), endInc: true };
}

function planRowid(entry) {
  if (entry.isNull) return EMPTY;
  if (entry.eq) {
    const rowid = exactRowid(entry.eq);
    return rowid === null ? EMPTY : { kind: 'rowidPoint', rowid };
  }
  if (entry.inList) {
    const ids = new Set(entry.inList.map(exactRowid).filter((id) => id !== null));
    return ids.size === 0 ? EMPTY : { kind: 'rowidPoints', rowids: [...ids].sort((a, b) => a - b) };
  }
  if (!entry.lower && !entry.upper) return null;
  const start = lowerRowid(entry.lower);
  const end = upperRowid(entry.upper);
  return start && end ? { kind: 'rowidRange', ...start, ...end } : EMPTY;
}

function prefixOf(index, bounds) {
  const vals = [];
  for (const col of index.cols) {
    const entry = bounds.get(col);
    const single = entry?.inList?.length === 1 ? entry.inList[0] : null;
    const value = entry?.isNull ? NULL_VAL : (entry?.eq ?? single);
    if (!value) return { vals, range: entry && (entry.lower || entry.upper) ? entry : null };
    vals.push(value);
  }
  return { vals, range: null };
}

function rangeKeys(vals, range) {
  const prefix = encodeKey(vals);
  const at = (bound) => encodeKey([...vals, bound.value]);
  let startKey = prefix;
  if (range.lower) startKey = range.lower.op === '>=' ? at(range.lower) : nextPrefix(at(range.lower));
  if (startKey === null) return null;
  const endKey = range.upper ? (range.upper.op === '<' ? at(range.upper) : nextPrefix(at(range.upper))) : encodeKey([...vals, NULL_VAL]);
  return { startKey, startInc: true, endKey, endInc: false };
}

function planIndex(index, bounds) {
  const { vals, range } = prefixOf(index, bounds);
  if (vals.length === 0 && !range) return null;
  const score = vals.length * 2 + (range ? 1 : 0) + (index.unique && vals.length === index.cols.length ? 0.5 : 0);
  if (!range) {
    const exactPrefixBytes = encodeKey(vals);
    return { score, plan: { kind: 'indexRange', index, ...buildPrefixRange(exactPrefixBytes), exactPrefixBytes } };
  }
  const keys = rangeKeys(vals, range);
  return { score, plan: keys ? { kind: 'indexRange', index, ...keys } : EMPTY };
}

export function planTableAccess(table, tableQualifiers, whereAst, outerScope, ctx) {
  const info = { qualifiers: tableQualifiers, colSet: new Set(table.columns.map((c) => c.name)) };
  const bounds = collectBounds(table, info, whereAst, outerScope, ctx);
  if (!bounds) return EMPTY;
  const pk = table.primaryKey;
  const rowidEntry = pk?.isRowidAlias && pk.cols.length === 1 ? bounds.get(pk.cols[0]) : null;
  const rowidPlan = rowidEntry ? planRowid(rowidEntry) : null;
  if (rowidPlan) return rowidPlan;
  let best = null;
  for (const index of table.indexes ?? []) {
    const candidate = planIndex(index, bounds);
    if (candidate && (!best || candidate.score > best.score)) best = candidate;
  }
  return best ? best.plan : TABLE_SCAN;
}
