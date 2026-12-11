// INI files: a plain-object view, and a document view that edits values in place and keeps comments and layout.

export class IniError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IniError';
  }
}

const NAME = /^[A-Za-z0-9._-]+$/;
const ESCAPES = { '\\': '\\', '"': '"', n: '\n', r: '\r', t: '\t' };
const TYPES = ['string', 'number', 'boolean', 'list'];
const TRUE_WORDS = ['true', 'yes', 'on', '1'], FALSE_WORDS = ['false', 'no', 'off', '0'];

const isCommentStart = char => char === '#' || char === ';';

function define(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function checkName(name, what) {
  if (typeof name !== 'string' || !NAME.test(name)) throw new IniError(`invalid ${what} name ${JSON.stringify(name)}`);
}

function checkSection(section) {
  if (section !== null) checkName(section, 'section');
}

// What follows a closing quote or `]`: nothing but blanks and an optional comment.
function trailingComment(rest, where) {
  const text = rest.trimStart();
  if (text === '') return null;
  if (isCommentStart(text[0])) return text;
  throw new IniError(`unexpected text after ${where}: ${JSON.stringify(text)}`);
}

function parseDoubleQuoted(text, start) {
  let value = '';
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') return { value, comment: trailingComment(text.slice(index + 1), 'quoted value') };
    if (char !== '\\') { value += char; continue; }
    const next = text[index + 1];
    if (!Object.hasOwn(ESCAPES, next ?? '')) throw new IniError(`unknown escape \\${next ?? ''}`);
    value += ESCAPES[next];
    index += 1;
  }
  throw new IniError('unclosed double quote');
}

function parseValue(text) {
  const start = text.length - text.trimStart().length;
  const first = text[start];
  if (first === undefined) return { value: '', comment: null };
  if (isCommentStart(first)) return { value: '', comment: text.slice(start) };
  if (first === '"') return parseDoubleQuoted(text, start + 1);
  if (first === "'") {
    const end = text.indexOf("'", start + 1);
    if (end < 0) throw new IniError('unclosed single quote');
    return { value: text.slice(start + 1, end), comment: trailingComment(text.slice(end + 1), 'quoted value') };
  }
  for (let index = start + 1; index < text.length; index += 1) {
    if (isCommentStart(text[index]) && (text[index - 1] === ' ' || text[index - 1] === '\t')) {
      return { value: text.slice(start, index).trim(), comment: text.slice(index) };
    }
  }
  return { value: text.trim(), comment: null };
}

function parseLine(raw) {
  const text = raw.trimStart();
  if (text.trim() === '') return { kind: 'blank', raw };
  if (isCommentStart(text[0])) return { kind: 'comment', raw };
  if (text[0] === '[') {
    const close = text.indexOf(']');
    if (close < 0) throw new IniError(`unclosed section header ${JSON.stringify(raw)}`);
    const name = text.slice(1, close).trim();
    checkName(name, 'section');
    trailingComment(text.slice(close + 1), 'section header');
    return { kind: 'section', raw, name };
  }
  const equals = raw.indexOf('=');
  if (equals < 0) throw new IniError(`missing = in ${JSON.stringify(raw)}`);
  const key = raw.slice(0, equals).trim();
  checkName(key, 'key');
  const indent = raw.slice(0, raw.length - text.length);
  return { kind: 'key', raw, key, indent, ...parseValue(raw.slice(equals + 1)) };
}

function encodeValue(value) {
  const text = String(value);
  const quote = text === '' || /^\s|\s$/.test(text) || /^["'#;]/.test(text) || /[\n\r\t]/.test(text) || /\s[#;]/.test(text);
  if (!quote) return text;
  return `"${text.replace(/[\\"\n\r\t]/g, char => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t' })[char])}"`;
}

function keyLine(key, value, indent = '', comment = null) {
  const line = { kind: 'key', key, indent, value: String(value), comment };
  line.raw = `${indent}${key} = ${encodeValue(value)}${comment ? ` ${comment}` : ''}`;
  return line;
}

function checkSetValue(value) {
  const ok = typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
  if (!ok) throw new TypeError('value must be a string, a finite number or a boolean');
}

function typed(value, type) {
  const text = value.trim();
  if (type === 'string') return value;
  if (type === 'boolean') {
    if (TRUE_WORDS.includes(text.toLowerCase())) return true;
    if (FALSE_WORDS.includes(text.toLowerCase())) return false;
  } else if (type === 'number') {
    const number = Number(text);
    if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text) && Number.isFinite(number)) return number === 0 ? 0 : number;
  } else {
    if (text === '') return [];
    const items = text.split(',').map(item => item.trim());
    if (!items.includes('')) return items;
  }
  throw new IniError(`value ${JSON.stringify(value)} is not a ${type}`);
}

class IniDocument {
  #lines;

  constructor(lines) {
    this.#lines = lines;
  }

  // Index range [start, end) of a section's lines; the global area has no header line.
  #range(section) {
    const header = section === null ? -1 : this.#lines.findIndex(line => line.kind === 'section' && line.name === section);
    if (section !== null && header < 0) return null;
    let end = header + 1;
    while (end < this.#lines.length && this.#lines[end].kind !== 'section') end += 1;
    return { header, start: header + 1, end };
  }

  #find(section, key) {
    checkSection(section);
    checkName(key, 'key');
    const range = this.#range(section);
    if (!range) return -1;
    for (let index = range.start; index < range.end; index += 1) {
      if (this.#lines[index].kind === 'key' && this.#lines[index].key === key) return index;
    }
    return -1;
  }

  get(section, key) {
    const index = this.#find(section, key);
    return index < 0 ? undefined : this.#lines[index].value;
  }

  has(section, key) {
    return this.#find(section, key) >= 0;
  }

  getTyped(section, key, type) {
    if (!TYPES.includes(type)) throw new IniError(`unknown type ${JSON.stringify(type)}`);
    const value = this.get(section, key);
    return value === undefined ? undefined : typed(value, type);
  }

  sections() {
    return this.#lines.filter(line => line.kind === 'section').map(line => line.name);
  }

  keys(section) {
    checkSection(section);
    const range = this.#range(section);
    if (!range) return [];
    return this.#lines.slice(range.start, range.end).filter(line => line.kind === 'key').map(line => line.key);
  }

  set(section, key, value) {
    const index = this.#find(section, key);
    checkSetValue(value);
    if (index >= 0) {
      const old = this.#lines[index];
      this.#lines[index] = keyLine(key, value, old.indent, old.comment);
      return;
    }
    const range = this.#range(section);
    if (!range) {
      while (this.#lines.length && this.#lines[this.#lines.length - 1].kind === 'blank') this.#lines.pop();
      if (this.#lines.length) this.#lines.push(parseLine(''));
      this.#lines.push({ kind: 'section', raw: `[${section}]`, name: section }, keyLine(key, value));
      return;
    }
    let at = range.start;
    for (let line = range.start; line < range.end; line += 1) if (this.#lines[line].kind === 'key') at = line + 1;
    this.#lines.splice(at, 0, keyLine(key, value));
  }

  delete(section, key) {
    const index = this.#find(section, key);
    if (index < 0) return false;
    this.#lines.splice(index, 1);
    return true;
  }

  deleteSection(section) {
    if (section === null) throw new IniError('the global area cannot be deleted');
    checkName(section, 'section');
    const range = this.#range(section);
    if (!range) return false;
    this.#lines.splice(range.header, range.end - range.header);
    return true;
  }

  toObject() {
    const result = { globals: {}, sections: {} };
    let target = result.globals;
    for (const line of this.#lines) {
      if (line.kind === 'section') define(result.sections, line.name, target = {});
      else if (line.kind === 'key') define(target, line.key, line.value);
    }
    return result;
  }

  stringify() {
    let end = this.#lines.length;
    while (end > 0 && this.#lines[end - 1].kind === 'blank') end -= 1;
    return end ? `${this.#lines.slice(0, end).map(line => line.raw).join('\n')}\n` : '';
  }
}

export function parseDocument(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const raws = text.split('\n').map(raw => (raw.endsWith('\r') ? raw.slice(0, -1) : raw));
  if (raws[raws.length - 1] === '') raws.pop();
  const lines = [], seen = new Map([[null, new Set()]]);
  let current = null;
  for (const raw of raws) {
    const line = parseLine(raw);
    if (line.kind === 'section') {
      if (seen.has(line.name)) throw new IniError(`duplicate section [${line.name}]`);
      seen.set(current = line.name, new Set());
    } else if (line.kind === 'key') {
      if (seen.get(current).has(line.key)) throw new IniError(`duplicate key ${line.key}`);
      seen.get(current).add(line.key);
    }
    lines.push(line);
  }
  return new IniDocument(lines);
}

export function parseIni(text) {
  return parseDocument(text).toObject();
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function entryLines(values) {
  return Object.entries(values).map(([key, value]) => {
    checkName(key, 'key');
    if (typeof value !== 'string') throw new IniError(`value of ${key} must be a string`);
    return keyLine(key, value).raw;
  });
}

export function stringifyIni(obj) {
  if (!isPlainObject(obj) || !isPlainObject(obj.globals) || !isPlainObject(obj.sections)
    || !Object.values(obj.sections).every(isPlainObject)) throw new TypeError('expected { globals, sections } objects');
  const out = entryLines(obj.globals);
  for (const [name, values] of Object.entries(obj.sections)) {
    checkName(name, 'section');
    if (out.length) out.push('');
    out.push(`[${name}]`, ...entryLines(values));
  }
  return out.length ? `${out.join('\n')}\n` : '';
}
