// Glob patterns with brace expansion, and ordered include/exclude rules over paths.

export class GlobError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GlobError';
  }
}

const MAX_EXPANSION = 1024;
const RANGE = /^(-?\d+)\.\.(-?\d+)$/;
const STEPPED = /^-?\d+\.\.-?\d+\.\.-?\d+$/;

function requireString(value, name) {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
}

function requireStringArray(value, name) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new TypeError(`${name} must be an array of strings`);
}

function readOptions(options) {
  if (options === undefined) return { dot: false, nocase: false };
  if (options === null || typeof options !== 'object') throw new TypeError('options must be an object');
  const { dot = false, nocase = false } = options;
  if (typeof dot !== 'boolean' || typeof nocase !== 'boolean') throw new TypeError('dot and nocase must be booleans');
  return { dot, nocase };
}

// Brace syntax tree: a sequence is a list of plain strings and groups; a group holds its branches (sequences).
function parseSequence(src, state, depth) {
  const items = [];
  let text = '';
  while (state.pos < src.length) {
    const ch = src[state.pos];
    if (ch === '\\') {
      text += src.slice(state.pos, state.pos + 2);
      state.pos += 2;
    } else if (ch === '{') {
      if (text) items.push(text);
      text = '';
      items.push(parseGroup(src, state, depth + 1));
    } else if (ch === '}' || ch === ',') {
      if (depth > 0) break;
      if (ch === '}') throw new GlobError(`unexpected "}" at ${state.pos}`);
      text += ch;
      state.pos += 1;
    } else {
      text += ch;
      state.pos += 1;
    }
  }
  if (text) items.push(text);
  return items;
}

function parseGroup(src, state, depth) {
  const open = state.pos;
  state.pos += 1;
  const branches = [parseSequence(src, state, depth)];
  while (src[state.pos] === ',') {
    state.pos += 1;
    branches.push(parseSequence(src, state, depth));
  }
  if (src[state.pos] !== '}') throw new GlobError(`unclosed "{" at ${open}`);
  state.pos += 1;
  return { branches, raw: src.slice(open + 1, state.pos - 1) };
}

function checkCount(count) {
  if (count > MAX_EXPANSION) throw new GlobError(`brace expansion gives more than ${MAX_EXPANSION} results`);
  return count;
}

function expandGroup(group) {
  if (group.branches.length > 1) {
    const out = [];
    for (const branch of group.branches) {
      const values = expandSequence(branch);
      checkCount(out.length + values.length);
      out.push(...values);
    }
    return out;
  }
  const range = RANGE.exec(group.raw);
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    checkCount(Math.abs(end - start) + 1);
    const step = start <= end ? 1 : -1;
    const out = [];
    for (let n = start; step > 0 ? n <= end : n >= end; n += step) out.push(String(n));
    return out;
  }
  if (STEPPED.test(group.raw)) throw new GlobError(`stepped ranges are not supported: {${group.raw}}`);
  return expandSequence(group.branches[0]).map(value => `{${value}}`);
}

function expandSequence(items) {
  let results = [''];
  for (const item of items) {
    const values = typeof item === 'string' ? [item] : expandGroup(item);
    checkCount(results.length * values.length);
    results = results.flatMap(prefix => values.map(value => prefix + value));
  }
  return results;
}

export function expandBraces(pattern) {
  requireString(pattern, 'pattern');
  const state = { pos: 0 };
  return expandSequence(parseSequence(pattern, state, 0));
}

const hex = ch => `\\u{${ch.codePointAt(0).toString(16)}}`;

function readClassChar(chars, state) {
  let ch = chars[state.pos];
  if (ch === '\\') {
    state.pos += 1;
    ch = chars[state.pos];
  }
  if (ch === undefined) throw new GlobError('unclosed "["');
  state.pos += 1;
  return ch;
}

// Reads a character class starting after "[" and returns its regex source.
function compileClass(chars, state) {
  let negate = false;
  if (chars[state.pos] === '!' || chars[state.pos] === '^') {
    negate = true;
    state.pos += 1;
  }
  const parts = [];
  for (;;) {
    if (state.pos >= chars.length) throw new GlobError('unclosed "["');
    if (chars[state.pos] === ']') break;
    const first = readClassChar(chars, state);
    if (chars[state.pos] === '-' && state.pos + 1 < chars.length && chars[state.pos + 1] !== ']') {
      state.pos += 1;
      const last = readClassChar(chars, state);
      if (first.codePointAt(0) > last.codePointAt(0)) throw new GlobError(`reversed range ${first}-${last}`);
      parts.push(`${hex(first)}-${hex(last)}`);
    } else {
      parts.push(hex(first));
    }
  }
  state.pos += 1;
  if (!parts.length) throw new GlobError('empty character class');
  return `[${negate ? '^' : ''}${parts.join('')}]`;
}

function compileSegment(text) {
  if (text === '**') return { globstar: true };
  const chars = Array.from(text);
  const state = { pos: 0 };
  let source = '';
  while (state.pos < chars.length) {
    const ch = chars[state.pos];
    state.pos += 1;
    if (ch === '\\') {
      if (state.pos >= chars.length) throw new GlobError('pattern ends with a lone "\\"');
      source += hex(chars[state.pos]);
      state.pos += 1;
    } else if (ch === '*') {
      if (chars[state.pos] === '*') throw new GlobError(`"**" must be a whole segment: ${text}`);
      source += '[^/]*';
    } else if (ch === '?') {
      source += '[^/]';
    } else if (ch === '[') {
      source += compileClass(chars, state);
    } else {
      source += hex(ch);
    }
  }
  const leadingDot = chars[0] === '.' || (chars[0] === '\\' && chars[1] === '.');
  return { globstar: false, leadingDot, regex: new RegExp(`^${source}$`, 'u') };
}

// Splits at unescaped "/" and drops one unescaped trailing "/" (a lone "/" stays).
function splitPattern(pattern) {
  const segments = [];
  let current = '';
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] === '\\') {
      current += pattern.slice(i, i + 2);
      i += 1;
    } else if (pattern[i] === '/') {
      segments.push(current);
      current = '';
    } else {
      current += pattern[i];
    }
  }
  segments.push(current);
  if (segments.length > 1 && segments[segments.length - 1] === '' && pattern !== '/') segments.pop();
  return segments;
}

function normalizePath(filePath) {
  let path = filePath.replace(/\\/g, '/');
  while (path.startsWith('./')) path = path.slice(2);
  path = path.replace(/\/{2,}/g, '/');
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

function matchSegments(patterns, segments, dot) {
  const memo = new Map();
  const hidden = segment => !dot && segment.startsWith('.');
  const visit = (p, s) => {
    const key = p * (segments.length + 1) + s;
    if (memo.has(key)) return memo.get(key);
    let result;
    if (p === patterns.length) result = s === segments.length;
    else if (patterns[p].globstar) result = visit(p + 1, s) || (s < segments.length && !hidden(segments[s]) && visit(p, s + 1));
    else if (s === segments.length || (hidden(segments[s]) && !patterns[p].leadingDot)) result = false;
    else result = patterns[p].regex.test(segments[s]) && visit(p + 1, s + 1);
    memo.set(key, result);
    return result;
  };
  return visit(0, 0);
}

export function compileGlob(pattern, options = {}) {
  requireString(pattern, 'pattern');
  const { dot, nocase } = readOptions(options);
  if (pattern.trim() === '') throw new GlobError('pattern is empty');
  const alternatives = expandBraces(pattern).map(alt => splitPattern(nocase ? alt.toLowerCase() : alt).map(compileSegment));
  return {
    pattern,
    test(filePath) {
      requireString(filePath, 'filePath');
      const path = normalizePath(nocase ? filePath.toLowerCase() : filePath);
      if (path === '') return false;
      const segments = path.split('/');
      return alternatives.some(alt => matchSegments(alt, segments, dot));
    },
  };
}

export function matchGlob(pattern, filePath, options = {}) {
  requireString(pattern, 'pattern');
  requireString(filePath, 'filePath');
  return compileGlob(pattern, options).test(filePath);
}

export function filterPaths(paths, rules, options = {}) {
  requireStringArray(paths, 'paths');
  requireStringArray(rules, 'rules');
  const opts = readOptions(options);
  const compiled = [];
  for (const rule of rules) {
    if (rule.trim() === '' || rule.startsWith('#')) continue;
    const negated = rule.startsWith('!');
    compiled.push({ negated, glob: compileGlob(negated ? rule.slice(1) : rule, opts) });
  }
  const initial = !compiled.some(rule => !rule.negated);
  return paths.filter(path => {
    let keep = initial;
    for (const rule of compiled) if (rule.glob.test(path)) keep = !rule.negated;
    return keep;
  });
}
