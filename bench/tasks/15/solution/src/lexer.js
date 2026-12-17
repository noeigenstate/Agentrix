import { VaultError } from './errors.js';

const TWO_CHAR_OPS = new Set(['||', '<>', '!=', '<=', '>=']);
const ONE_CHAR_OPS = new Set(['<', '>', '=', '+', '-', '*', '/', '%', '(', ')', ',', '.', ';']);

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch > '\x7f';
}

function isIdentPart(ch) {
  return isIdentStart(ch) || isDigit(ch);
}

function lineStartsOf(sql) {
  const starts = [0];
  for (let i = 0; i < sql.length; i += 1) if (sql[i] === '\n') starts.push(i + 1);
  return starts;
}

function positionOf(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - starts[lo] + 1, offset };
}

export function syntaxError(message, pos) {
  const where = pos ? ` at line ${pos.line}, column ${pos.column}` : '';
  return new VaultError('SYNTAX_ERROR', `${message}${where}`, pos ? { line: pos.line, column: pos.column, offset: pos.offset } : null);
}

function readQuoted(sql, start, quote, pos) {
  let i = start + 1;
  let text = '';
  for (;;) {
    if (i >= sql.length) throw syntaxError(quote === "'" ? 'Unterminated string literal' : 'Unterminated quoted identifier', pos);
    if (sql[i] === quote) {
      if (sql[i + 1] !== quote) return { text, end: i + 1 };
      text += quote;
      i += 2;
    } else {
      text += sql[i];
      i += 1;
    }
  }
}

function readNumber(sql, start, pos) {
  let i = start;
  let real = false;
  while (isDigit(sql[i])) i += 1;
  if (sql[i] === '.') {
    real = true;
    i += 1;
    while (isDigit(sql[i])) i += 1;
  }
  if (sql[i] === 'e' || sql[i] === 'E') {
    real = true;
    i += 1;
    if (sql[i] === '+' || sql[i] === '-') i += 1;
    if (!isDigit(sql[i])) throw syntaxError('Malformed numeric literal', pos);
    while (isDigit(sql[i])) i += 1;
  }
  if (i < sql.length && isIdentPart(sql[i])) throw syntaxError('Malformed numeric literal', pos);
  return { type: real ? 'REAL_LIT' : 'INT_LIT', value: sql.slice(start, i), end: i };
}

function readParam(sql, start, pos) {
  if (sql[start] === '?') return { value: null, end: start + 1 };
  let i = start + 1;
  while (isDigit(sql[i])) i += 1;
  const n = Number(sql.slice(start + 1, i));
  if (i === start + 1 || !Number.isSafeInteger(n) || n < 1) throw syntaxError('Invalid parameter reference', pos);
  if (i < sql.length && isIdentPart(sql[i])) throw syntaxError('Invalid parameter reference', pos);
  return { value: n, end: i };
}

function skipTrivia(sql, start, starts) {
  let i = start;
  for (;;) {
    const ch = sql[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
    } else if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
    } else if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      if (close < 0) throw syntaxError('Unterminated block comment', positionOf(starts, i));
      i = close + 2;
    } else {
      return i;
    }
  }
}

function readToken(sql, i, pos) {
  const ch = sql[i];
  if (isIdentStart(ch)) {
    let end = i + 1;
    while (end < sql.length && isIdentPart(sql[end])) end += 1;
    return { type: 'IDENT', value: sql.slice(i, end).toLowerCase(), quoted: false, end };
  }
  if (ch === '"') {
    const { text, end } = readQuoted(sql, i, '"', pos);
    if (text === '') throw syntaxError('Empty quoted identifier', pos);
    return { type: 'IDENT', value: text, quoted: true, end };
  }
  if (ch === "'") {
    const { text, end } = readQuoted(sql, i, "'", pos);
    return { type: 'STRING', value: text, end };
  }
  if (isDigit(ch) || (ch === '.' && isDigit(sql[i + 1]))) return readNumber(sql, i, pos);
  if (ch === '?' || ch === '$') return { type: 'PARAM', ...readParam(sql, i, pos) };
  const two = sql.slice(i, i + 2);
  if (TWO_CHAR_OPS.has(two)) return { type: 'OP', value: two, end: i + 2 };
  if (ONE_CHAR_OPS.has(ch)) return { type: 'OP', value: ch, end: i + 1 };
  throw syntaxError(`Unexpected character '${ch}'`, pos);
}

/**
 * Splits SQL text into tokens: IDENT (value lower-cased unless quoted), STRING, INT_LIT/REAL_LIT
 * (value = raw source text), PARAM (value null for `?`, N for `$N`), OP and a final EOF.
 * Each token carries line, column (1-based) and offset.
 */
export function tokenize(sql) {
  if (typeof sql !== 'string') throw new VaultError('INVALID_ARGUMENT', 'SQL must be a string');
  const starts = lineStartsOf(sql);
  const tokens = [];
  let i = skipTrivia(sql, 0, starts);
  while (i < sql.length) {
    const pos = positionOf(starts, i);
    const { end, ...token } = readToken(sql, i, pos);
    tokens.push({ ...token, ...pos });
    i = skipTrivia(sql, end, starts);
  }
  tokens.push({ type: 'EOF', value: null, ...positionOf(starts, sql.length) });
  return tokens;
}
