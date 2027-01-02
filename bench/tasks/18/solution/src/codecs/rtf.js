// Paragraphs as nested groups of control words and text (chapter 12).
import { fail } from '../errors.js';
import { latin1 } from '../bytes.js';
import { startReading, startWriting } from '../limits.js';
import { createLosses } from '../losses.js';
import { emptyDocument, isDate, isText, setMeta } from '../model.js';

const SIGN = '{\\rtf';
const DEEPEST = 100;
const ROLES = ['body', 'head', 'quote'];
const DROPPED_GROUPS = ['fonttbl', 'colortbl', 'stylesheet', 'pict', 'header', 'footer', 'footnote'];
const SILENT = ['rtf', 'ansi', 'ansicpg', 'deff', 'deflang', 'viewkind'];
const SILENT_TIMES = ['hr', 'min', 'sec'];
const CHARS = {
  tab: '\t', line: '\n', emdash: '\u2014', endash: '\u2013', lquote: '\u2018', rquote: '\u2019',
  ldblquote: '\u201c', rdblquote: '\u201d', bullet: '\u2022',
};
const SYMBOLS = { '\\': '\\', '{': '{', '}': '}', '~': '\u00a0', _: '\u2011', '-': '' };
const INFO_GROUPS = { title: 'title', author: 'author', creatim: 'created' };

export const probe = (bytes) => latin1(bytes.subarray(0, 6)) === `${SIGN}1`;

// Cuts the source into braces, control words, symbols and characters. Every token must end before the input does.
function createScanner(bytes) {
  const source = latin1(bytes);
  let at = 0;
  const ended = () => fail('TRUNCATED', bytes.length);
  const word = (start) => {
    const pattern = /\\([A-Za-z]+)(?:(-?)(\d+))?/y;
    pattern.lastIndex = start;
    const [whole, name, sign, digits] = pattern.exec(source);
    at = start + whole.length;
    if (at >= source.length) ended();
    if (digits?.length > 10) fail('SYNTAX', start);
    if (source[at] === ' ') at += 1;
    const value = digits === undefined ? null : Number(sign + digits);
    if (name === 'bin') {
      if (value < 0) fail('SYNTAX', start);
      at += value ?? 0;
    }
    return { type: 'word', at: start, name, value };
  };
  const next = () => {
    while (source[at] === '\r' || source[at] === '\n') at += 1;
    if (at >= source.length) ended();
    const start = at;
    const char = source[at];
    at += 1;
    if (char === '{') return { type: 'open', at: start };
    if (char === '}') return { type: 'close', at: start };
    if (char !== '\\') return { type: 'char', at: start, text: char };
    if (at >= source.length) ended();
    if (/[A-Za-z]/.test(source[at])) return word(start);
    const symbol = source[at];
    at += 1;
    if (symbol === '\r' || symbol === '\n') return { type: 'word', at: start, name: 'par', value: null };
    if (symbol !== "'") return { type: 'symbol', at: start, symbol };
    if (at + 2 > source.length) ended();
    const digits = source.slice(at, at + 2);
    if (!/^[\da-f]{2}$/i.test(digits)) fail('SYNTAX', start);
    at += 2;
    return { type: 'char', at: start, text: String.fromCharCode(Number.parseInt(digits, 16)) };
  };
  return {
    next,
    get at() {
      return at;
    },
    back(token) {
      at = token.at;
    },
    // The control word or symbol right behind an opening brace, without taking it.
    opening() {
      const start = at;
      if (source[at] !== '\\') return null;
      const token = next();
      at = start;
      return token.type === 'symbol' ? token.symbol : token.name;
    },
    skipGroup() {
      for (let depth = 1; depth > 0;) {
        const { type } = next();
        if (type === 'open') depth += 1;
        if (type === 'close') depth -= 1;
      }
    },
  };
}

// Collects what `write` is given, and puts the halves of a surrogate pair together.
function createSink(write) {
  let high = null;
  const complete = () => {
    if (high) fail('SYNTAX', high.at);
  };
  return {
    complete,
    put(text, at, style) {
      const isLow = /^[\udc00-\udfff]$/.test(text);
      if (isLow && high) {
        const whole = high.text + text;
        high = null;
        write(whole, at, style);
        return;
      }
      complete();
      if (isLow) fail('SYNTAX', at);
      if (/^[\ud800-\udbff]$/.test(text)) high = { text, at };
      else if (isText(text)) write(text, at, style);
      else fail('SYNTAX', at);
    },
  };
}

function createParagraphs(doc, meter) {
  let runs = [];
  const sink = createSink((text, at, { bold, italic }) => {
    const last = runs.at(-1);
    if (text === '') return;
    if (last && last.bold === bold && last.italic === italic) last.text += text;
    else runs.push({ text, bold, italic });
  });
  return {
    put: sink.put,
    end(role, at) {
      sink.complete();
      meter.block(at);
      meter.units(runs.reduce((sum, run) => sum + run.text.length, 0), at);
      doc.blocks.push({ kind: 'para', role, runs });
      runs = [];
    },
    // Text behind the last \par is a paragraph of its own.
    finish(role, at) {
      sink.complete();
      if (runs.length > 0) this.end(role, at);
    },
  };
}

// The place where the text of an info group goes; `end` runs at its closing brace.
function createMetaSink(field, start, doc, losses) {
  let text = '';
  const sink = createSink((more) => {
    text += more;
  });
  return {
    put: sink.put,
    end: (_, at) => sink.put('\n', at),
    finish() {
      sink.complete();
      setMeta(doc, losses, field, text, start);
    },
  };
}

function createDaySink(start, doc, losses) {
  const parts = {};
  return {
    parts,
    put(text, at) {
      if (text !== ' ') fail('SYNTAX', at);
    },
    end: (_, at) => fail('SYNTAX', at),
    finish() {
      const [year, month, day] = ['yr', 'mo', 'dy'].map((name) => String(parts[name] ?? '').padStart(2, '0'));
      const date = `${year}-${month}-${day}`;
      if (!isDate(date)) fail('SYNTAX', start);
      setMeta(doc, losses, 'created', date, start);
    },
  };
}

const createInfoSink = () => ({
  put(text, at) {
    if (text !== ' ') fail('SYNTAX', at);
  },
  end: (_, at) => fail('SYNTAX', at),
  finish() {},
});

function readUnicode({ at, value }, state, scanner) {
  if (value === null) fail('SYNTAX', at);
  const unit = value < 0 ? value + 65536 : value;
  if (unit < 0 || unit > 65535 || value < -32768) fail('RANGE', at);
  state.sink.put(String.fromCharCode(unit), at, state);
  for (let left = state.fallback; left > 0; left -= 1) {
    const token = scanner.next();
    if (token.type !== 'char' && !(token.type === 'symbol' && '\\{}'.includes(token.symbol))) {
      scanner.back(token);
      return;
    }
  }
}

function readWord(token, state, { scanner, losses }) {
  const { at, name, value } = token;
  if (state.sink.parts && Object.hasOwn({ yr: 0, mo: 0, dy: 0 }, name)) state.sink.parts[name] = value;
  else if (state.sink.parts && SILENT_TIMES.includes(name)) return;
  else if (Object.hasOwn(CHARS, name)) state.sink.put(CHARS[name], at, state);
  else if (name === 'par') state.sink.end(state.role, at);
  else if (name === 'b') state.bold = value !== 0;
  else if (name === 'i') state.italic = value !== 0;
  else if (name === 'plain') Object.assign(state, { bold: false, italic: false });
  else if (name === 'pard') state.role = 'body';
  else if (name === 's' && (value === null || ROLES[value])) state.role = ROLES[value ?? 0];
  else if (name === 'uc') state.fallback = value >= 0 && value !== null ? value : fail('SYNTAX', at);
  else if (name === 'u') readUnicode(token, state, scanner);
  else if (name === 'mac' || name === 'pc') fail('UNSUPPORTED', at);
  else if (!SILENT.includes(name)) losses.dropped(at);
}

// Opens a group: the state of the new group, or null when the whole group was left out.
function openGroup({ at }, state, { scanner, doc, losses }) {
  const name = scanner.opening();
  const inInfo = state.sink.isInfo;
  if (name === '*' || DROPPED_GROUPS.includes(name) || (inInfo && !Object.hasOwn(INFO_GROUPS, name ?? ''))) {
    losses.dropped(at);
    scanner.skipGroup();
    return null;
  }
  if (!inInfo && name !== 'info') return { ...state, owner: false };
  scanner.next();
  if (!inInfo) return { ...state, sink: { ...createInfoSink(), isInfo: true }, owner: true };
  const field = INFO_GROUPS[name];
  const sink = field === 'created' ? createDaySink(at, doc, losses) : createMetaSink(field, at, doc, losses);
  return { ...state, sink, owner: true };
}

function readStart(bytes) {
  const sign = latin1(bytes.subarray(0, SIGN.length));
  if (sign !== SIGN.slice(0, sign.length)) fail('SYNTAX', 0);
  const scanner = createScanner(bytes);
  scanner.next();
  const first = scanner.next();
  if (first.name !== 'rtf') fail('SYNTAX', 0);
  if (first.value !== 1) fail('UNSUPPORTED', 1);
  return scanner;
}

export function parse(bytes, options) {
  const meter = startReading(bytes, options);
  const doc = emptyDocument();
  const losses = createLosses();
  const scanner = readStart(bytes);
  const context = { scanner, doc, losses };
  const groups = [{ bold: false, italic: false, role: 'body', fallback: 0, sink: createParagraphs(doc, meter), owner: true }];
  while (groups.length > 0) {
    const token = scanner.next();
    const state = groups.at(-1);
    if (token.type === 'open') {
      const group = openGroup(token, state, context);
      if (group && groups.length >= DEEPEST) fail('LIMIT', token.at);
      if (group) groups.push(group);
    } else if (token.type === 'close') {
      if (state.owner) state.sink.finish(state.role, token.at);
      groups.pop();
    } else if (token.type === 'word') readWord(token, state, context);
    else if (token.type === 'char') state.sink.put(token.text, token.at, state);
    else if (token.symbol === '*') fail('SYNTAX', token.at);
    else if (Object.hasOwn(SYMBOLS, token.symbol)) state.sink.put(SYMBOLS[token.symbol], token.at, state);
    else losses.dropped(token.at);
  }
  const stray = bytes.subarray(scanner.at).findIndex((byte) => byte !== 0x20 && byte !== 0x0d && byte !== 0x0a);
  if (stray >= 0) fail('SYNTAX', scanner.at + stray);
  return { doc, losses: losses.list() };
}

const ESCAPES = { '\n': '\\line ', '\t': '\\tab ', '\\': '\\\\', '{': '\\{', '}': '\\}' };

// Works on single UTF-16 units, so a character outside the first plane takes two \u words.
const escapeText = (text) => text.replace(/[^ -~]|[\\{}]/g, (unit) => {
  if (Object.hasOwn(ESCAPES, unit)) return ESCAPES[unit];
  const code = unit.charCodeAt(0);
  return code < 256 ? `\\'${code.toString(16)}` : `\\u${code} `;
});

function runText({ text, bold, italic }) {
  const words = `${bold ? '\\b' : ''}${italic ? '\\i' : ''}`;
  return words ? `{${words} ${escapeText(text)}}` : escapeText(text);
}

function infoText({ title, author, created }) {
  const parts = [title && `{\\title ${escapeText(title)}}`, author && `{\\author ${escapeText(author)}}`];
  if (created) {
    const [year, month, day] = created.split('-').map(Number);
    parts.push(`{\\creatim\\yr${year}\\mo${month}\\dy${day}}`);
  }
  const text = parts.join('');
  return text && `{\\info${text}}\n`;
}

export function write(doc, options) {
  startWriting(doc, options);
  const losses = createLosses();
  let text = `${SIGN}1\\ansi\\uc0\n${infoText(doc)}`;
  doc.blocks.forEach((block, index) => {
    if (block.kind === 'para') text += `\\pard\\s${ROLES.indexOf(block.role)} ${block.runs.map(runText).join('')}\\par\n`;
    else losses.dropped(`blocks[${index}]`);
  });
  return { bytes: new Uint8Array(Buffer.from(`${text}}\n`, 'latin1')), losses: losses.list() };
}
