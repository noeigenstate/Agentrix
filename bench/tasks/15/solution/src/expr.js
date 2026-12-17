import { VaultError } from './errors.js';

const MAX_INT = 2n ** 53n - 1n;
const AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max']);
const WINDOW_FNS = new Set(['row_number', 'rank', 'dense_rank', 'lag', 'lead']);
const TYPE_ALIASES = new Map([
  ['INTEGER', 'INTEGER'], ['INT', 'INTEGER'], ['REAL', 'REAL'], ['FLOAT', 'REAL'], ['DOUBLE', 'REAL'],
  ['TEXT', 'TEXT'], ['BOOLEAN', 'BOOLEAN'], ['BOOL', 'BOOLEAN'],
]);

function fail(code, message) {
  throw new VaultError(code, message);
}

export const NULL_VAL = Object.freeze({ type: 'NULL', value: null });
export const TRUE_VAL = Object.freeze({ type: 'BOOLEAN', value: true });
export const FALSE_VAL = Object.freeze({ type: 'BOOLEAN', value: false });

export function intVal(n) {
  if (!Number.isInteger(n)) fail('TYPE_ERROR', `Not an integer: ${n}`);
  if (!Number.isSafeInteger(n)) fail('NUMERIC_OVERFLOW', `Integer out of range: ${n}`);
  return { type: 'INTEGER', value: n + 0 };
}

export function realVal(n) {
  if (!Number.isFinite(n)) fail('NUMERIC_OVERFLOW', 'Real value is not finite');
  return { type: 'REAL', value: n === 0 ? 0 : n };
}

export function textVal(s) {
  return { type: 'TEXT', value: s };
}

export function boolVal(b) {
  return b ? TRUE_VAL : FALSE_VAL;
}

function bigIntVal(big) {
  if (big > MAX_INT || big < -MAX_INT) fail('NUMERIC_OVERFLOW', 'Integer out of range');
  return { type: 'INTEGER', value: Number(big) + 0 };
}

export function fromJsParam(v) {
  if (v === null) return NULL_VAL;
  if (typeof v === 'boolean') return boolVal(v);
  if (typeof v === 'string') return textVal(v);
  if (typeof v === 'number') return Number.isSafeInteger(v) ? intVal(v) : realVal(v);
  return fail('TYPE_ERROR', `Unsupported parameter type: ${typeof v}`);
}

export function toJsValue(tv) {
  if (tv.type === 'NULL') return null;
  if (tv.type === 'REAL' && tv.value === 0) return 0;
  return tv.value;
}

function normalizeType(colType) {
  const type = TYPE_ALIASES.get(String(colType).toUpperCase());
  if (!type) fail('TYPE_ERROR', `Unknown column type: ${colType}`);
  return type;
}

export function coerceToColumnType(tv, colType) {
  const type = normalizeType(colType);
  if (tv.type === 'NULL' || tv.type === type) return tv;
  if (tv.type === 'INTEGER' && type === 'REAL') return realVal(tv.value);
  return fail('TYPE_ERROR', `Cannot store ${tv.type} in ${type} column`);
}

const isNumeric = (tv) => tv.type === 'INTEGER' || tv.type === 'REAL';

export function compareValues(a, b) {
  if (a.type === 'NULL' || b.type === 'NULL') return null;
  if (isNumeric(a) && isNumeric(b)) return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  if (a.type !== b.type) fail('TYPE_ERROR', `Cannot compare ${a.type} with ${b.type}`);
  if (a.type === 'TEXT') {
    if (a.value === b.value) return 0;
    return Math.sign(Buffer.compare(Buffer.from(a.value, 'utf8'), Buffer.from(b.value, 'utf8')));
  }
  if (a.type === 'BOOLEAN') return Number(a.value) - Number(b.value);
  return fail('TYPE_ERROR', `Cannot compare ${a.type} values`);
}

export function compareSort(a, b, desc = false, nullsFirst = desc) {
  const aNull = a.type === 'NULL';
  const bNull = b.type === 'NULL';
  if (aNull || bNull) {
    if (aNull && bNull) return 0;
    return aNull === nullsFirst ? -1 : 1;
  }
  const c = compareValues(a, b);
  if (c === 0) return 0;
  return desc ? -c : c;
}

export function valuesDistinct(a, b) {
  const aNull = a.type === 'NULL';
  const bNull = b.type === 'NULL';
  if (aNull || bNull) return aNull !== bNull;
  return compareValues(a, b) !== 0;
}

export function valueKeyString(tv) {
  switch (tv.type) {
    case 'NULL': return 'n';
    case 'BOOLEAN': return tv.value ? 'b:1' : 'b:0';
    case 'INTEGER': case 'REAL': return `d:${String(tv.value === 0 ? 0 : tv.value)}`;
    case 'TEXT': return `t:${tv.value}`;
    default: return fail('TYPE_ERROR', `Unknown value type: ${tv.type}`);
  }
}

export function isTruthy(tv) {
  if (tv.type === 'NULL') return false;
  if (tv.type !== 'BOOLEAN') fail('TYPE_ERROR', `Expected BOOLEAN but got ${tv.type}`);
  return tv.value;
}

export function isCheckFailed(tv) {
  if (tv.type === 'NULL') return false;
  if (tv.type !== 'BOOLEAN') fail('TYPE_ERROR', `Expected BOOLEAN but got ${tv.type}`);
  return !tv.value;
}

export function rowBinding(qualifier, names, row) {
  const columns = names.map((name, i) => ({ name, value: row?.[i] ?? NULL_VAL }));
  return { qualifiers: qualifier == null ? [] : [qualifier], columns };
}

export function createScope(bindings, outer = null) {
  const lookup = (qualifier, col) => {
    const matches = [];
    for (const binding of bindings) {
      if (qualifier && !binding.qualifiers.includes(qualifier)) continue;
      for (const column of binding.columns) if (column.name === col) matches.push(column.value);
    }
    if (matches.length > 1) fail('CATALOG_ERROR', `Column reference is ambiguous: ${qualifier ? `${qualifier}.` : ''}${col}`);
    if (matches.length === 1) return matches[0];
    if (outer) return outer.lookup(qualifier, col);
    return fail('CATALOG_ERROR', `Unknown column: ${qualifier ? `${qualifier}.` : ''}${col}`);
  };
  return { lookup, outer };
}

export function evalAssignments(table, row, assignments, scope, ctx) {
  const next = row.slice();
  for (const { column, value } of assignments) next[table.colIndex.get(column)] = evalExpr(value, scope, ctx);
  return next;
}

function evalLiteral(node) {
  switch (node.literalType) {
    case 'null': return NULL_VAL;
    case 'boolean': return boolVal(node.value);
    case 'text': return textVal(node.value);
    case 'integer': return bigIntVal(BigInt(node.value));
    case 'real': return realVal(Number(node.value));
    default: return fail('TYPE_ERROR', `Unknown literal type: ${node.literalType}`);
  }
}

function requireBool(tv, op) {
  if (tv.type !== 'NULL' && tv.type !== 'BOOLEAN') fail('TYPE_ERROR', `${op} requires BOOLEAN but got ${tv.type}`);
  return tv.type === 'NULL' ? null : tv.value;
}

function requireNumeric(tv, op) {
  if (tv.type !== 'NULL' && !isNumeric(tv)) fail('TYPE_ERROR', `${op} requires a number but got ${tv.type}`);
}

const fromTri = (t) => (t === null ? NULL_VAL : boolVal(t));

function and3(a, b) {
  if (a === false || b === false) return false;
  return a === null || b === null ? null : true;
}

function or3(a, b) {
  if (a === true || b === true) return true;
  return a === null || b === null ? null : false;
}

const not3 = (t) => (t === null ? null : !t);

function evalUnary(node, scope, ctx) {
  const v = evalExpr(node.operand, scope, ctx);
  if (node.op === 'not') return fromTri(not3(requireBool(v, 'NOT')));
  requireNumeric(v, `unary ${node.op}`);
  if (v.type === 'NULL' || node.op === '+') return v;
  return v.type === 'INTEGER' ? bigIntVal(-BigInt(v.value)) : realVal(-v.value);
}

function intArith(op, x, y) {
  if ((op === '/' || op === '%') && y === 0n) fail('DIVISION_BY_ZERO', 'Division by zero');
  switch (op) {
    case '+': return bigIntVal(x + y);
    case '-': return bigIntVal(x - y);
    case '*': return bigIntVal(x * y);
    case '/': return bigIntVal(x / y);
    default: return bigIntVal(x % y);
  }
}

function realArith(op, x, y) {
  if ((op === '/' || op === '%') && y === 0) fail('DIVISION_BY_ZERO', 'Division by zero');
  switch (op) {
    case '+': return realVal(x + y);
    case '-': return realVal(x - y);
    case '*': return realVal(x * y);
    case '/': return realVal(x / y);
    default: return realVal(x % y);
  }
}

function arith(op, a, b) {
  requireNumeric(a, op);
  requireNumeric(b, op);
  if (a.type === 'NULL' || b.type === 'NULL') return NULL_VAL;
  if (a.type === 'INTEGER' && b.type === 'INTEGER') return intArith(op, BigInt(a.value), BigInt(b.value));
  return realArith(op, a.value, b.value);
}

function concat(a, b) {
  for (const v of [a, b]) if (v.type !== 'NULL' && v.type !== 'TEXT') fail('TYPE_ERROR', `|| requires TEXT but got ${v.type}`);
  if (a.type === 'NULL' || b.type === 'NULL') return NULL_VAL;
  return textVal(a.value + b.value);
}

function compareOp(op, a, b) {
  const c = compareValues(a, b);
  if (c === null) return NULL_VAL;
  switch (op) {
    case '=': return boolVal(c === 0);
    case '<>': case '!=': return boolVal(c !== 0);
    case '<': return boolVal(c < 0);
    case '<=': return boolVal(c <= 0);
    case '>': return boolVal(c > 0);
    default: return boolVal(c >= 0);
  }
}

function evalBinary(node, scope, ctx) {
  const a = evalExpr(node.left, scope, ctx);
  const b = evalExpr(node.right, scope, ctx);
  switch (node.op) {
    case 'and': return fromTri(and3(requireBool(a, 'AND'), requireBool(b, 'AND')));
    case 'or': return fromTri(or3(requireBool(a, 'OR'), requireBool(b, 'OR')));
    case '||': return concat(a, b);
    case '+': case '-': case '*': case '/': case '%': return arith(node.op, a, b);
    default: return compareOp(node.op, a, b);
  }
}

function evalBetween(node, scope, ctx) {
  const v = evalExpr(node.expr, scope, ctx);
  const low = compareValues(v, evalExpr(node.low, scope, ctx));
  const high = compareValues(v, evalExpr(node.high, scope, ctx));
  const inside = and3(low === null ? null : low >= 0, high === null ? null : high <= 0);
  return fromTri(node.not ? not3(inside) : inside);
}

function subqueryColumn(query, scope, ctx) {
  const result = ctx.evalSubquery(query, scope);
  if (result.columns.length !== 1) fail('CARDINALITY_ERROR', 'Subquery must return exactly one column');
  return result.rows;
}

function inCandidates(node, scope, ctx) {
  if (node.query) return subqueryColumn(node.query, scope, ctx).map((row) => () => row[0]);
  return node.list.map((item) => () => evalExpr(item, scope, ctx));
}

function evalIn(node, scope, ctx) {
  const v = evalExpr(node.expr, scope, ctx);
  const candidates = inCandidates(node, scope, ctx);
  let found = false;
  if (candidates.length > 0 && v.type === 'NULL') found = null;
  for (let i = 0; i < candidates.length && found !== true && v.type !== 'NULL'; i += 1) {
    const c = compareValues(v, candidates[i]());
    if (c === null) found = null;
    else if (c === 0) found = true;
  }
  return fromTri(node.not ? not3(found) : found);
}

function evalScalarSubquery(node, scope, ctx) {
  const rows = subqueryColumn(node.query, scope, ctx);
  if (rows.length > 1) fail('CARDINALITY_ERROR', 'Scalar subquery returned more than one row');
  return rows.length === 0 ? NULL_VAL : rows[0][0];
}

function evalCase(node, scope, ctx) {
  const operand = node.operand ? evalExpr(node.operand, scope, ctx) : null;
  for (const { when, then } of node.whens) {
    const w = evalExpr(when, scope, ctx);
    const hit = operand ? compareValues(operand, w) === 0 : isTruthy(w);
    if (hit) return evalExpr(then, scope, ctx);
  }
  return node.elseExpr ? evalExpr(node.elseExpr, scope, ctx) : NULL_VAL;
}

function textToInteger(s) {
  if (!/^[+-]?\d+$/.test(s)) fail('INVALID_ARGUMENT', `Invalid INTEGER text: '${s}'`);
  return bigIntVal(BigInt(s));
}

function textToReal(s) {
  const n = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s) ? Number(s) : NaN;
  if (!Number.isFinite(n)) fail('INVALID_ARGUMENT', `Invalid REAL text: '${s}'`);
  return realVal(n);
}

function toBoolean(v) {
  if (v.type === 'INTEGER' && (v.value === 0 || v.value === 1)) return boolVal(v.value === 1);
  const word = v.type === 'TEXT' ? v.value.toLowerCase() : null;
  if (word === 'true' || word === 'false') return boolVal(word === 'true');
  return fail('INVALID_ARGUMENT', `Cannot cast ${v.type} value to BOOLEAN`);
}

function castValue(v, type) {
  if (v.type === 'NULL' || v.type === type) return v;
  if (type === 'TEXT' && v.type !== 'TEXT') return textVal(String(v.value));
  if (type === 'REAL' && v.type === 'INTEGER') return realVal(v.value);
  if (type === 'INTEGER' && v.type === 'REAL') {
    if (Math.abs(v.value) >= 2 ** 53) fail('NUMERIC_OVERFLOW', 'REAL value out of INTEGER range');
    return intVal(Math.trunc(v.value));
  }
  if (v.type === 'TEXT' && type === 'INTEGER') return textToInteger(v.value);
  if (v.type === 'TEXT' && type === 'REAL') return textToReal(v.value);
  if (type === 'BOOLEAN' && (v.type === 'INTEGER' || v.type === 'TEXT')) return toBoolean(v);
  return fail('TYPE_ERROR', `Cannot cast ${v.type} to ${type}`);
}

function likeTokens(pattern, escape) {
  const tokens = [];
  const chars = [...pattern];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (escape !== null && ch === escape) {
      if (i + 1 >= chars.length) fail('INVALID_ARGUMENT', 'LIKE pattern ends with escape character');
      i += 1;
      tokens.push({ kind: 'lit', ch: chars[i] });
    } else if (ch === '%') {
      if (tokens.at(-1)?.kind !== 'any') tokens.push({ kind: 'any' });
    } else tokens.push(ch === '_' ? { kind: 'one' } : { kind: 'lit', ch });
  }
  return tokens;
}

function likeMatch(text, tokens) {
  const s = [...text];
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (i < s.length) {
    const t = tokens[j];
    if (t && (t.kind === 'one' || (t.kind === 'lit' && t.ch === s[i]))) {
      i += 1;
      j += 1;
    } else if (t && t.kind === 'any') {
      star = j;
      j += 1;
      mark = i;
    } else if (star >= 0) {
      j = star + 1;
      mark += 1;
      i = mark;
    } else return false;
  }
  while (tokens[j]?.kind === 'any') j += 1;
  return j === tokens.length;
}

function evalLike(node, scope, ctx) {
  const parts = [node.expr, node.pattern, node.escape].map((e) => (e ? evalExpr(e, scope, ctx) : null));
  for (const v of parts) if (v && v.type !== 'NULL' && v.type !== 'TEXT') fail('TYPE_ERROR', `LIKE requires TEXT but got ${v.type}`);
  const [value, pattern, escape] = parts;
  if (escape && escape.type !== 'NULL' && [...escape.value].length !== 1) {
    fail('INVALID_ARGUMENT', 'ESCAPE must be exactly one character');
  }
  if (value.type === 'NULL' || pattern.type === 'NULL' || escape?.type === 'NULL') return NULL_VAL;
  const matched = likeMatch(value.value, likeTokens(pattern.value, escape ? escape.value : null));
  return boolVal(node.not ? !matched : matched);
}

function requireArgs(node, count) {
  const ok = count === 'many' ? node.args.length >= 1 : node.args.length === count;
  if (!ok || node.star || node.distinct) fail('INVALID_ARGUMENT', `Wrong arguments for ${node.name}()`);
}

function evalAbs(v) {
  requireNumeric(v, 'ABS');
  if (v.type === 'NULL') return v;
  if (v.type === 'INTEGER') return bigIntVal(BigInt(v.value) < 0n ? -BigInt(v.value) : BigInt(v.value));
  return realVal(Math.abs(v.value));
}

function evalLength(v) {
  if (v.type === 'NULL') return v;
  if (v.type !== 'TEXT') fail('TYPE_ERROR', `LENGTH requires TEXT but got ${v.type}`);
  return intVal([...v.value].length);
}

function evalCall(node, scope, ctx) {
  if (node.over || AGGREGATES.has(node.name) || WINDOW_FNS.has(node.name)) {
    if (!ctx.evalAggOrWin) fail('SYNTAX_ERROR', `${node.name}() is not allowed here`);
    return ctx.evalAggOrWin(node, scope);
  }
  const arg = (i) => evalExpr(node.args[i], scope, ctx);
  switch (node.name) {
    case 'coalesce':
      requireArgs(node, 'many');
      for (let i = 0; i < node.args.length; i += 1) {
        const v = arg(i);
        if (v.type !== 'NULL') return v;
      }
      return NULL_VAL;
    case 'nullif': {
      requireArgs(node, 2);
      const a = arg(0);
      return compareValues(a, arg(1)) === 0 ? NULL_VAL : a;
    }
    case 'abs': requireArgs(node, 1); return evalAbs(arg(0));
    case 'length': requireArgs(node, 1); return evalLength(arg(0));
    default: return fail('CATALOG_ERROR', `Unknown function: ${node.name}`);
  }
}

function evalParam(node, ctx) {
  const value = ctx.params?.[node.index - 1];
  if (!value) fail('INVALID_ARGUMENT', `Missing value for parameter ${node.index}`);
  return value;
}

export function evalExpr(node, scope, ctx) {
  switch (node.type) {
    case 'literal': return evalLiteral(node);
    case 'column': return scope.lookup(node.table, node.name);
    case 'param': return evalParam(node, ctx);
    case 'unary': return evalUnary(node, scope, ctx);
    case 'binary': return evalBinary(node, scope, ctx);
    case 'isNull': return boolVal((evalExpr(node.expr, scope, ctx).type === 'NULL') !== node.not);
    case 'isDistinct': {
      const distinct = valuesDistinct(evalExpr(node.left, scope, ctx), evalExpr(node.right, scope, ctx));
      return boolVal(distinct !== node.not);
    }
    case 'between': return evalBetween(node, scope, ctx);
    case 'in': return evalIn(node, scope, ctx);
    case 'exists': return boolVal(ctx.evalSubquery(node.query, scope).rows.length > 0);
    case 'scalarSubquery': return evalScalarSubquery(node, scope, ctx);
    case 'case': return evalCase(node, scope, ctx);
    case 'cast': return castValue(evalExpr(node.expr, scope, ctx), normalizeType(node.dataType));
    case 'like': return evalLike(node, scope, ctx);
    case 'call': return evalCall(node, scope, ctx);
    default: return fail('SYNTAX_ERROR', `Unsupported expression: ${node.type}`);
  }
}

function exprText(node) {
  switch (node.type) {
    case 'column': return node.table ? `${node.table}.${node.name}` : node.name;
    case 'literal': return node.literalType === 'text' ? `'${node.value}'` : String(node.value);
    case 'param': return `$${node.index}`;
    case 'unary': return node.op === 'not' ? `not ${exprText(node.operand)}` : `${node.op}${exprText(node.operand)}`;
    case 'binary': return `${exprText(node.left)} ${node.op} ${exprText(node.right)}`;
    case 'cast': return `cast(${exprText(node.expr)} as ${String(node.dataType).toLowerCase()})`;
    case 'call': {
      const args = node.star ? '*' : `${node.distinct ? 'distinct ' : ''}${node.args.map(exprText).join(', ')}`;
      return `${node.name}(${args})`;
    }
    default: return node.type.toLowerCase();
  }
}

export function defaultColumnName(selectItem) {
  if (selectItem.alias) return selectItem.alias;
  const { expr } = selectItem;
  if (expr.type === 'column') return expr.name;
  return exprText(expr);
}
