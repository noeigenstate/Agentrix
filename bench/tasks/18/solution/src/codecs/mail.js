// Paragraphs and files as the parts of one letter (chapter 14).
import { fail } from '../errors.js';
import { fromUtf8, join, latin1, utf8 } from '../bytes.js';
import { startReading, startWriting } from '../limits.js';
import { createLosses } from '../losses.js';
import { emptyDocument, isDate, isFileName, isText, LAST_SECOND, setMeta } from '../model.js';

const META = { subject: 'title', from: 'author', date: 'created' };
const PART_HEADERS = ['content-type', 'content-transfer-encoding', 'content-disposition', 'content-description'];
const TOP_HEADERS = [...Object.keys(META), 'mime-version', ...PART_HEADERS];
const NAMELESS = 'unnamed';
const BOUNDARY = '=_paperport';
const CRLF = '\r\n';
const QUOTED_LINE = 64;
const BASE64_LINE = 60;
const WORD_BYTES = 45;

export const probe = (bytes) => /^[A-Za-z][A-Za-z0-9-]*:/.test(latin1(bytes.subarray(0, 80)));

// The lines from `start` to `end`: `stop` is behind the text, `next` behind the line end.
function* linesOf(bytes, start, end) {
  for (let at = start; at < end;) {
    const feed = bytes.subarray(at, end).indexOf(0x0a);
    const next = feed < 0 ? end : at + feed + 1;
    let stop = feed < 0 ? end : next - 1;
    if (feed >= 0 && stop > at && bytes[stop - 1] === 0x0d) stop -= 1;
    yield { at, stop, next, text: latin1(bytes.subarray(at, stop)) };
    at = next;
  }
}

// The headers up to the empty line: a map by lower-case name, and the place of the body.
function readHeaders(bytes, start, end, known, losses) {
  const headers = [];
  let body = -1;
  for (const { at, text, next, stop } of linesOf(bytes, start, end)) {
    if (text === '' && next > stop) {
      body = next;
      break;
    }
    headers.push({ at, text });
  }
  if (body < 0 && end === bytes.length) fail('TRUNCATED', bytes.length);
  if (body < 0) fail('SYNTAX', start);
  const unfolded = [];
  for (const { at, text } of headers) {
    const stray = text.search(/[^\t -~]/);
    if (stray >= 0) fail('SYNTAX', at + stray);
    if (/^[ \t]/.test(text) && unfolded.length > 0) {
      unfolded.at(-1).text += text;
      continue;
    }
    if (!/^[!-9;-~]+:/.test(text)) fail('SYNTAX', at);
    unfolded.push({ at, text });
  }
  const fields = new Map();
  for (const { at, text } of unfolded) {
    const cut = text.indexOf(':');
    const name = text.slice(0, cut).toLowerCase();
    if (!known.includes(name) || fields.has(name)) losses.dropped(at);
    else fields.set(name, { at, value: text.slice(cut + 1).replaceAll('\t', ' ').replace(/^ +| +$/g, '') });
  }
  return { fields, body };
}

// `value; name=token; name="quoted"` with names in lower case; the first of two equal names counts.
function readParams({ at, value }) {
  const main = value.split(';', 1)[0];
  const params = new Map();
  for (let rest = value.slice(main.length); rest.trim() !== '';) {
    const match = /^;[ \t]*([^ \t=;"]+)=(?:"((?:[^"\\]|\\.)*)"|([^ \t;"]+))[ \t]*(?=;|$)/.exec(rest);
    if (!match) fail('SYNTAX', at);
    const name = match[1].toLowerCase();
    if (!params.has(name)) params.set(name, match[2]?.replace(/\\(.)/g, '$1') ?? match[3]);
    rest = rest.slice(match[0].length);
  }
  return { at, main: main.trim().toLowerCase(), params };
}

function decodeCharset(bytes, charset, codeAt, textAt) {
  const name = charset.toLowerCase();
  if (name === 'iso-8859-1') return latin1(bytes);
  if (name !== 'utf-8' && name !== 'us-ascii') fail('UNSUPPORTED', codeAt);
  if (name === 'us-ascii' && bytes.some((byte) => byte >= 0x80)) fail('SYNTAX', textAt);
  return fromUtf8(bytes) ?? fail('SYNTAX', textAt);
}

const isBase64 = (text) => text.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(text);

function wordBytes(kind, text, at) {
  if (kind === 'B' || kind === 'b') return isBase64(text) ? Buffer.from(text, 'base64') : fail('SYNTAX', at);
  if (/=(?![\dA-Fa-f]{2})/.test(text)) fail('SYNTAX', at);
  const plain = text.replaceAll('_', ' ').replace(/=(..)/g, (_, digits) => String.fromCharCode(Number.parseInt(digits, 16)));
  return Buffer.from(plain, 'latin1');
}

// Encoded words back to text; the blanks between two of them do not count.
function decodeWords({ at, value }) {
  const joined = value.replace(/(=\?[^? \t]+\?[BbQq]\?[^? \t]*\?=)[ \t]+(?==\?[^? \t]+\?[BbQq]\?[^? \t]*\?=)/g, '$1');
  return joined.replace(/=\?([^? \t]+)\?([BbQq])\?([^? \t]*)\?=/g, (_, charset, kind, text) => (
    decodeCharset(wordBytes(kind, text, at), charset, at, at)));
}

// Soft line ends go, blanks at a line's end go, `=XX` is a byte, all else stays as it is.
function decodeQuoted(bytes, start, end) {
  const pieces = [];
  for (const { at, stop, next, text } of linesOf(bytes, start, end)) {
    const line = text.replace(/[ \t]+$/, '');
    const soft = line.endsWith('=');
    const body = soft ? line.slice(0, -1) : line;
    const bad = body.search(/=(?![\dA-Fa-f]{2})/);
    if (bad >= 0) fail('SYNTAX', at + bad);
    pieces.push(body.replace(/=(..)/g, (_, digits) => String.fromCharCode(Number.parseInt(digits, 16))));
    if (!soft) pieces.push(bytes.subarray(stop, next));
  }
  return join(pieces);
}

function decodeBase64(bytes, start, end) {
  const text = latin1(bytes.subarray(start, end));
  const stray = text.search(/[^A-Za-z0-9+/= \t\r\n]/);
  if (stray >= 0) fail('SYNTAX', start + stray);
  const plain = text.replace(/[ \t\r\n]/g, '');
  return isBase64(plain) ? new Uint8Array(Buffer.from(plain, 'base64')) : fail('SYNTAX', start);
}

function decodeBody(bytes, body, end, encoding) {
  switch (encoding?.value.toLowerCase() ?? '7bit') {
    case '7bit':
    case '8bit':
    case 'binary':
      return bytes.slice(body, end);
    case 'quoted-printable':
      return decodeQuoted(bytes, body, end);
    case 'base64':
      return decodeBase64(bytes, body, end);
    default:
      return fail('UNSUPPORTED', encoding.at);
  }
}

function fileName(disposition) {
  const wide = disposition?.params.get('filename*');
  if (wide === undefined) return disposition?.params.get('filename');
  const [, charset, text] = /^([^']*)'[^']*'(.*)$/.exec(wide) ?? fail('SYNTAX', disposition.at);
  if (/%(?![\dA-Fa-f]{2})/.test(text)) fail('SYNTAX', disposition.at);
  const plain = text.replace(/%(..)/g, (_, digits) => String.fromCharCode(Number.parseInt(digits, 16)));
  return decodeCharset(Buffer.from(plain, 'latin1'), charset, disposition.at, disposition.at);
}

function readFile(start, data, fields, disposition, losses) {
  const named = fileName(disposition);
  const name = isFileName(named) ? named : NAMELESS;
  if (name !== named) losses.changed(start);
  const time = disposition?.params.get('modified');
  if (time !== undefined && (!/^\d{1,10}$/.test(time) || Number(time) > LAST_SECOND)) fail('SYNTAX', disposition.at);
  const note = fields.get('content-description');
  if (note) losses.dropped(note.at);
  return { kind: 'file', name, modified: time === undefined ? null : Number(time), bytes: data };
}

function readPara(data, type, fields, body, losses) {
  const text = decodeCharset(data, type?.params.get('charset') ?? 'utf-8', type?.at, body).replaceAll(CRLF, '\n');
  if (!isText(text)) fail('SYNTAX', body);
  const note = fields.get('content-description');
  const role = note && ['head', 'quote'].find((name) => name === note.value);
  if (note && !role) losses.dropped(note.at);
  return { kind: 'para', role: role ?? 'body', runs: text ? [{ text, bold: false, italic: false }] : [] };
}

// One part, or the whole letter when it is not in parts.
function readPart(bytes, { start, body, end, fields, type }, { doc, losses, meter }) {
  if (/^(multipart|message)\//.test(type?.main ?? '')) {
    losses.dropped(start);
    return;
  }
  const disposition = fields.has('content-disposition') ? readParams(fields.get('content-disposition')) : undefined;
  const isFile = disposition?.main === 'attachment' || (type && type.main !== 'text/plain');
  const data = decodeBody(bytes, body, end, fields.get('content-transfer-encoding'));
  const block = isFile ? readFile(start, data, fields, disposition, losses) : readPara(data, type, fields, body, losses);
  meter.block(start);
  meter.units(isFile ? data.length : block.runs[0]?.text.length ?? 0, start);
  doc.blocks.push(block);
}

// The stretches between the boundary lines; the line end before a boundary belongs to the boundary. `after` is null when no
// last boundary follows.
function splitParts(bytes, body, boundary) {
  const parts = [];
  let part = null;
  let before = body;
  for (const { at, stop, next, text } of linesOf(bytes, body, bytes.length)) {
    const mark = text.replace(/[ \t]+$/, '');
    if (mark === `--${boundary}` || mark === `--${boundary}--`) {
      if (part) parts.push({ start: part, end: Math.max(part, before) });
      else parts.before = at;
      if (mark.endsWith('--') && mark.length > boundary.length + 2) return { parts, first: parts.before, after: next };
      part = next;
    }
    before = stop;
  }
  return { parts, first: parts.before, after: null };
}

function dropStray(bytes, start, end, losses) {
  const at = latin1(bytes.subarray(start, end)).search(/[^ \t\r\n]/);
  if (at >= 0) losses.dropped(start + at);
}

function readMeta(fields, doc, losses) {
  for (const [name, field] of Object.entries(META)) {
    const header = fields.get(name);
    if (!header) continue;
    if (field === 'created' && !isDate(header.value)) fail('SYNTAX', header.at);
    setMeta(doc, losses, field, field === 'created' ? header.value : decodeWords(header), header.at);
  }
}

export function parse(bytes, options) {
  const meter = startReading(bytes, options);
  const context = { doc: emptyDocument(), losses: createLosses(), meter };
  const { doc, losses } = context;
  const typeOf = (headers) => (headers.has('content-type') ? readParams(headers.get('content-type')) : null);
  const { fields, body } = readHeaders(bytes, 0, bytes.length, TOP_HEADERS, losses);
  readMeta(fields, doc, losses);
  const type = typeOf(fields);
  if (!type?.main.startsWith('multipart/')) {
    readPart(bytes, { start: 0, body, end: bytes.length, fields, type }, context);
    return { doc, losses: losses.list() };
  }
  const boundary = type.params.get('boundary');
  if (!boundary) fail('SYNTAX', type.at);
  const { parts, first, after } = splitParts(bytes, body, boundary);
  for (const { start, end } of parts) {
    const part = readHeaders(bytes, start, end, PART_HEADERS, losses);
    readPart(bytes, { start, end, ...part, type: typeOf(part.fields) }, context);
  }
  // Only now, as the parts that are there may already pass the limits.
  if (after === null) fail('TRUNCATED', bytes.length);
  dropStray(bytes, body, first, losses);
  dropStray(bytes, after, bytes.length, losses);
  return { doc, losses: losses.list() };
}

// Words of at most 45 bytes that never cut a character.
function encodeWords(text) {
  if (/^[ -~]*$/.test(text) && !text.includes('=?')) return text;
  const words = [''];
  for (const char of text) {
    if (utf8(words.at(-1) + char).length > WORD_BYTES) words.push('');
    words[words.length - 1] += char;
  }
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word).toString('base64')}?=`).join(`${CRLF} `);
}

const hexByte = (byte) => byte.toString(16).toUpperCase().padStart(2, '0');

function quoteLine(text) {
  const bytes = utf8(text);
  let out = '';
  let width = 0;
  bytes.forEach((byte, index) => {
    const isLast = index === bytes.length - 1;
    const isBlank = byte === 0x20 || byte === 0x09;
    const plain = isBlank ? !isLast : byte > 0x20 && byte < 0x7f && byte !== 0x3d;
    const unit = plain ? String.fromCharCode(byte) : `=${hexByte(byte)}`;
    if (width + unit.length > (isLast ? QUOTED_LINE : QUOTED_LINE - 1)) {
      out += `=${CRLF}`;
      width = 0;
    }
    out += unit;
    width += unit.length;
  });
  return out;
}

function paraPart({ role, runs }) {
  const text = runs.map((run) => run.text).join('');
  return [
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    ...(role === 'body' ? [] : [`Content-Description: ${role}`]),
    '',
    ...text.split('\n').map(quoteLine),
  ];
}

const percent = (byte) => {
  const char = String.fromCharCode(byte);
  return /[A-Za-z0-9._-]/.test(char) ? char : `%${hexByte(byte)}`;
};

function filePart({ name, modified, bytes }) {
  const plain = /^[ -~]*$/.test(name);
  const label = plain ? `filename="${name.replaceAll('"', '\\"')}"` : `filename*=UTF-8''${Array.from(utf8(name), percent).join('')}`;
  return [
    'Content-Type: application/octet-stream',
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; ${label}${modified === null ? '' : `; modified=${modified}`}`,
    '',
    ...(Buffer.from(bytes).toString('base64').match(new RegExp(`.{1,${BASE64_LINE}}`, 'g')) ?? ['']),
  ];
}

export function write(doc, options) {
  startWriting(doc, options);
  const losses = createLosses();
  const lines = [];
  if (doc.title) lines.push(`Subject: ${encodeWords(doc.title)}`);
  if (doc.author) lines.push(`From: ${encodeWords(doc.author)}`);
  if (doc.created) lines.push(`Date: ${doc.created}`);
  lines.push('MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${BOUNDARY}"`, '');
  doc.blocks.forEach((block, index) => {
    const path = `blocks[${index}]`;
    if (block.kind !== 'para' && block.kind !== 'file') {
      losses.dropped(path);
      return;
    }
    if (block.kind === 'para' && block.runs.some((run) => run.bold || run.italic)) losses.changed(`${path}.runs`);
    const part = block.kind === 'para' ? paraPart(block) : filePart(block);
    lines.push(`--${BOUNDARY}`);
    for (const line of part) lines.push(line);
  });
  lines.push(`--${BOUNDARY}--`, '');
  return { bytes: new Uint8Array(Buffer.from(lines.join(CRLF), 'latin1')), losses: losses.list() };
}
