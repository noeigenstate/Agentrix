// Paragraphs as an old word processor kept them: dot commands, toggles and soft line ends (chapter 13).
import { fail } from '../errors.js';
import { join, latin1 } from '../bytes.js';
import { startReading, startWriting } from '../limits.js';
import { createLosses } from '../losses.js';
import { emptyDocument, isDate, ROLES, setMeta } from '../model.js';

const SIGN = '.ws 1\r\n';
const BOLD = 0x02;
const TAB = 0x09;
const FEED = 0x0a;
const BREAK = 0x0b;
const RETURN = 0x0d;
const HARD_SPACE = 0x0f;
const ITALIC = 0x19;
const END = 0x1a;
const WIDE_START = 0x1b;
const WIDE_END = 0x1c;
const SPACE = 0x20;
const DOT = 0x2e;
const HIGH = 0x80;
const SOFT_RETURN = RETURN | HIGH;
const SOFT_SPACE = SPACE | HIGH;
const LINE = 65;
const SECTOR = 128;

const isVisible = (byte) => byte > SPACE && byte < 0x7f;

export const probe = (bytes) => latin1(bytes.subarray(0, SIGN.length)) === SIGN;

// The character of the three bytes 1B cc 1C.
function wideAt(bytes, at) {
  const code = bytes[at + 1];
  if (at + 1 < bytes.length && code !== DOT && code < 0xa0) fail('SYNTAX', at);
  if (at + 2 >= bytes.length) fail('TRUNCATED', bytes.length);
  return bytes[at + 2] === WIDE_END ? String.fromCharCode(code) : fail('SYNTAX', at);
}

// A line feed must follow the return at `at`; gives the place behind both.
function pastReturn(bytes, at) {
  if (at + 1 >= bytes.length) fail('TRUNCATED', bytes.length);
  return bytes[at + 1] === FEED ? at + 2 : fail('SYNTAX', at);
}

// The text of a dot command and the place of the next line.
function readCommand(bytes, start) {
  let text = '';
  for (let at = start; ;) {
    if (at >= bytes.length) fail('TRUNCATED', bytes.length);
    const byte = bytes[at];
    if (byte === RETURN) return { text, next: pastReturn(bytes, at) };
    if (byte === WIDE_START) {
      text += wideAt(bytes, at);
      at += 3;
    } else {
      if (byte !== SPACE && !isVisible(byte)) fail('SYNTAX', at);
      text += String.fromCharCode(byte);
      at += 1;
    }
  }
}

function runCommand(text, at, state) {
  const { doc, losses } = state;
  const [, name, value = ''] = /^\.([A-Za-z]{2})(?: (.*))?$/.exec(text) ?? [];
  switch (name?.toLowerCase()) {
    case 'ti':
      setMeta(doc, losses, 'title', value, at);
      break;
    case 'au':
      setMeta(doc, losses, 'author', value, at);
      break;
    case 'da':
      if (!isDate(value)) fail('SYNTAX', at);
      setMeta(doc, losses, 'created', value, at);
      break;
    case 'ro':
      if (!ROLES.includes(value)) fail('SYNTAX', at);
      if (state.role) losses.dropped(state.role.at);
      state.role = { at, value };
      break;
    default:
      losses.dropped(at);
  }
}

// The character a byte stands for, or null when it stands for none.
function charOf(byte) {
  if (byte === SPACE || byte === TAB) return String.fromCharCode(byte);
  if (byte === BREAK) return '\n';
  if (byte === HARD_SPACE) return '\u00a0';
  return isVisible(byte & ~HIGH) ? String.fromCharCode(byte & ~HIGH) : null;
}

function startParagraph(state) {
  state.runs = [];
  state.bold = false;
  state.italic = false;
}

function endParagraph(state, at) {
  const { runs, role, doc, meter } = state;
  meter.block(at);
  meter.units(runs.reduce((sum, run) => sum + run.text.length, 0), at);
  doc.blocks.push({ kind: 'para', role: role?.value ?? 'body', runs });
  state.role = null;
  startParagraph(state);
}

function addChar({ runs, bold, italic }, char) {
  const last = runs.at(-1);
  if (last && last.bold === bold && last.italic === italic) last.text += char;
  else runs.push({ text: char, bold, italic });
}

// Reads one byte or group of bytes inside a paragraph and gives the place behind it.
function readText(bytes, at, state) {
  const byte = bytes[at];
  const char = charOf(byte);
  if (char) addChar(state, char);
  else if (byte === WIDE_START) {
    addChar(state, wideAt(bytes, at));
    return at + 3;
  } else if (byte === SOFT_RETURN) return pastReturn(bytes, at);
  else if (byte === BOLD) state.bold = !state.bold;
  else if (byte === ITALIC) state.italic = !state.italic;
  else if (byte === FEED || (byte > SPACE && byte !== SOFT_SPACE)) fail('SYNTAX', at);
  else if (byte !== SOFT_SPACE) state.losses.dropped(at);
  return at + 1;
}

function readSign(bytes) {
  const sign = latin1(bytes.subarray(0, SIGN.length));
  const version = /^\.ws (\d+)/.exec(sign)?.[1];
  if (version && Number(version) !== 1) fail('UNSUPPORTED', 4);
  if (sign !== SIGN.slice(0, sign.length)) fail('SYNTAX', 0);
  if (bytes.length < SIGN.length) fail('TRUNCATED', bytes.length);
}

export function parse(bytes, options) {
  const meter = startReading(bytes, options);
  const doc = emptyDocument();
  const losses = createLosses();
  const state = { doc, losses, meter, role: null };
  readSign(bytes);
  startParagraph(state);
  let lineStart = true;
  let at = SIGN.length;
  while (at < bytes.length && bytes[at] !== END) {
    if (lineStart && bytes[at] === DOT) {
      const command = readCommand(bytes, at);
      runCommand(command.text, at, state);
      at = command.next;
    } else if (bytes[at] === RETURN) {
      const next = pastReturn(bytes, at);
      endParagraph(state, at);
      lineStart = true;
      at = next;
    } else {
      lineStart = false;
      at = readText(bytes, at, state);
    }
  }
  if (state.runs.length > 0) endParagraph(state, at);
  if (state.role) losses.dropped(state.role.at);
  return { doc, losses: losses.list() };
}

const wide = (char) => [WIDE_START, char.charCodeAt(0), WIDE_END];

// The bytes of one character, or null when the format has none for it.
function bytesOf(char) {
  const code = char.codePointAt(0);
  if (char === '\n') return [BREAK];
  if (code === TAB || code === SPACE || isVisible(code)) return [code];
  return code >= 0xa0 && code <= 0xff ? wide(char) : null;
}

const QUESTION = [0x3f];

function commandBytes(name, text, onUnknown) {
  const bytes = [...text].flatMap((char) => {
    const known = bytesOf(char);
    if (!known) onUnknown();
    return known ?? QUESTION;
  });
  return [`.${name} `, bytes, '\r\n'];
}

// Words with the spaces behind them; a line feed is a piece of its own.
function piecesOf(cells) {
  const pieces = [];
  let piece = null;
  cells.forEach((cell, index) => {
    const isSpace = cell.char === ' ';
    const before = cells[index - 1]?.char;
    if (!piece || cell.char === '\n' || before === '\n' || (!isSpace && before === ' ')) {
      piece = { cells: [], width: 0 };
      pieces.push(piece);
    }
    piece.cells.push(cell);
    if (!isSpace) piece.width = piece.cells.length;
  });
  return pieces;
}

// One paragraph as groups of bytes, with soft line ends before the words that would pass column 65.
function paragraphGroups(runs, onUnknown) {
  const cells = runs.flatMap(({ text, bold, italic }) => [...text].map((char) => ({ char, bold, italic })));
  const groups = [];
  let style = { bold: false, italic: false };
  let column = 0;
  for (const piece of piecesOf(cells)) {
    if (piece.cells[0].char !== '\n' && column > 0 && column + piece.width > LINE) {
      groups.push([SOFT_RETURN, FEED]);
      column = 0;
    }
    for (const { char, bold, italic } of piece.cells) {
      if (bold !== style.bold) groups.push([BOLD]);
      if (italic !== style.italic) groups.push([ITALIC]);
      style = { bold, italic };
      const known = bytesOf(char);
      if (!known) onUnknown();
      groups.push(char === '.' && groups.length === 0 ? wide(char) : known ?? QUESTION);
    }
    column = piece.cells[0].char === '\n' ? 0 : column + piece.cells.length;
  }
  return [...groups, [RETURN, FEED]];
}

// The last visible character before anything else carries the high bit.
function markWordEnds(groups) {
  const isWord = (group) => group?.length === 1 && isVisible(group[0]);
  return groups.flatMap((group, index) => (isWord(group) && !isWord(groups[index + 1]) ? [group[0] | HIGH] : group));
}

export function write(doc, options) {
  startWriting(doc, options);
  const losses = createLosses();
  const pieces = [SIGN];
  if (doc.title) pieces.push(...commandBytes('ti', doc.title, () => losses.changed('title')));
  if (doc.author) pieces.push(...commandBytes('au', doc.author, () => losses.changed('author')));
  if (doc.created) pieces.push(`.da ${doc.created}\r\n`);
  doc.blocks.forEach((block, index) => {
    const path = `blocks[${index}]`;
    if (block.kind !== 'para') {
      losses.dropped(path);
      return;
    }
    if (block.role !== 'body') pieces.push(`.ro ${block.role}\r\n`);
    pieces.push(markWordEnds(paragraphGroups(block.runs, () => losses.changed(`${path}.runs`))));
  });
  const body = join(pieces);
  const fill = new Uint8Array(SECTOR - (body.length % SECTOR)).fill(END);
  return { bytes: join([body, fill]), losses: losses.list() };
}
