import type { IBuffer, IBufferCellPosition, ILinkProvider, Terminal } from '@xterm/xterm';

type LinkCandidate = { start: number; end: number; target: string };

// The scan reads a line in passes, each trying only the places where its match can start, so no part of the text is
// read more than a few times: a pattern tried from every character of a long line (a Chinese label of thousands of
// characters) read the rest of the line again from each one, and a 3,000-character label took 300 ms.

// What the passes ask of a character, one bit each. A path is made of names, runs of NAME, joined by single slashes;
// APART are the name characters that, beside a bracket, do not make it part of a path.
const NAME = 1, SLASH = 2, LETTER = 4, WORD = 8, QUOTE = 16, QUOTE_END = 32, LABEL_END = 64, LINE_END = 128, APART = 256;
const NAMES = /[\p{L}\p{N}_.@~%$+&=()[\]-]+/iuy;
const CLASSES: [number, RegExp][] = [[NAME, new RegExp(NAMES, 'giu')], [SLASH, /[\\/]/g], [LETTER, /[a-z]+/giu], [WORD, /[a-z\d_@]+/giu],
  [QUOTE, /["'`“「‘]/g], [QUOTE_END, /[”」’]/g], [LABEL_END, /\]/g], [LINE_END, /[\r\n]/g], [APART, /[@()[\]\u0345]/g]];
let table: Uint16Array | undefined;
// The classes of every character up to U+FFFF (none for half of a pair), read from their patterns once: asking a
// pattern takes some 30 ns a character.
function classes() {
  if (table) return table;
  const codes = new Uint16Array(0x10000), found = new Uint16Array(0x10000);
  for (let code = 0; code < codes.length; code++) codes[code] = code >> 11 === 0x1b ? 0 : code;
  const every = new TextDecoder('utf-16le').decode(codes);
  for (const [kind, pattern] of CLASSES) {
    for (const { index, 0: run } of every.matchAll(pattern)) for (let code = index; code < index + run.length; code++) found[code] |= kind;
  }
  return table = found;
}

// The first place at or after `at` whose character is of one of `kinds` (the text's length for none). Asked for places
// in increasing order, it reads each character once.
function finder(text: string, kinds: number) {
  const is = classes();
  let found = -1;
  return (at: number) => {
    if (found < at) for (found = Math.min(at, text.length); found < text.length && !(is[text.charCodeAt(found)] & kinds);) found++;
    return found;
  };
}

const MARKDOWN_LINK = /\[[^\]\r\n]+\]\(((?:[^()\r\n]|\([^()\r\n]*\))+)\)/y;
// Markdown links: from a "[" to its first "]", which a "(" must follow. Where that fails, it fails alike for every "["
// before the same "]".
function markdownLinks(text: string, found: (start: number, end: number, target: string) => void) {
  const labelEnd = finder(text, LABEL_END | LINE_END);
  for (let at = text.indexOf('['); at >= 0;) {
    const end = labelEnd(at + 1);
    MARKDOWN_LINK.lastIndex = at;
    const match = text.startsWith('](', end) ? MARKDOWN_LINK.exec(text) : null, next = match ? at + match[0].length : end;
    if (match) found(at, next, match[1].replace(/^<|>$/g, ''));
    at = text.indexOf('[', next);
  }
}

// The words in quotes on one line: from a ", ' or ` to the next one alike, or from a “ 「 ‘ to the next ” 」 ’.
function quotedWords(text: string, found: (start: number, end: number, quote: string) => void) {
  const open = finder(text, QUOTE), close = finder(text, QUOTE_END | LINE_END), lineEnd = finder(text, LINE_END);
  for (let at = open(0); at < text.length;) {
    const quote = text[at], end = quote < '\x7f' ? text.indexOf(quote, at + 2) : close(at + 2), whole = end > 0 && end < lineEnd(at + 1);
    if (whole) found(at + 1, end, quote);
    at = open((whole ? end : at) + 1);
  }
}

// A file name ends in an extension: a "." with a name character before it and a letter after it (.md), then a line
// number or none (.html:12:3, .ts#L12C3).
const EXTENSION = /\.[a-z][a-z\d]{0,15}/iuy, POSITION = /:\d+(?::\d+)?|#L\d+(?:C\d+)?/iuy;
const endOf = (text: string, at: number, sticky: RegExp) => { sticky.lastIndex = at; return sticky.test(text) ? sticky.lastIndex : at; };
const afterLine = (text: string, at: number) => text[at] === ':' && text[at + 1] >= '0' && text[at + 1] <= '9' || text[at] === '#' ? endOf(text, at, POSITION) : at;

// For each place in a run of names, where the run starts (-1 elsewhere); for each in a chain of runs joined by single
// slashes, where the chain ends; and for each chain with an extension, its start and its last extension's ".".
function nameParts(text: string) {
  const is = classes(), size = text.length + 1, runStart = new Int32Array(size).fill(-1), chainEnd = new Int32Array(size), files: number[] = [];
  // The table knows no character beyond U+FFFF: from the first half of one, the pattern reads the rest of the run.
  const runEnd = (at: number) => {
    while (is[text.charCodeAt(at)] & NAME) at++;
    return text.charCodeAt(at) >> 10 === 0x36 ? endOf(text, at, NAMES) : at;
  };
  for (let chain = 0; chain < text.length; chain++) {
    let run = chain, end = runEnd(run), dot = -1;
    for (let next = end; next > run; next = is[text.charCodeAt(end)] & SLASH ? runEnd(run) : run) {
      end = next;
      for (let at = run; at < end; at++) {
        runStart[at] = run;
        if (text.charCodeAt(at) === 46 && at > run && is[text.charCodeAt(at + 1)] & LETTER) dot = at;
      }
      run = end + 1;
    }
    for (let at = chain; at < end; at++) chainEnd[at] = end;
    if (dot >= 0) files.push(chain, dot);
    chain = end;
  }
  return { runStart, chainEnd, files };
}
type NameParts = ReturnType<typeof nameParts>;

// The paths text.matchAll finds with /(?:[a-z]:[\\/]|[\\/]{2}|~[\\/]|\.{1,2}[\\/]|[\\/]|[a-z\d_@]NAME*[\\/])
// (?:NAME+[\\/])*NAME*(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)?/giu: the first root that fits, the rest of the chain of names
// after it with a slash that ends it, and a line number.
function pathNames(text: string, { runStart, chainEnd }: NameParts, found: (start: number, end: number) => void) {
  const is = classes(), code = (at: number) => text.charCodeAt(at), slash = (at: number) => is[code(at)] & SLASH;
  const nextSlash = finder(text, SLASH), nextWord = finder(text, WORD);
  for (let at = 0, slashAt = 0; (slashAt = nextSlash(at)) < text.length;) {
    // Every root ends at a slash, so the next path starts at the first slash from here, at an X:/, ../, ~/ or ./ that
    // slash ends, or at the first letter, digit, _ or @ of the name before it, whichever comes first.
    const last = code(slashAt - 1), run = runStart[slashAt - 1] ?? -1;
    const two = slashAt - 2 >= at && (last === 58 && is[code(slashAt - 2)] & LETTER || last === 46 && code(slashAt - 2) === 46);
    const root = two ? slashAt - 2 : slashAt - 1 >= at && (last === 126 || last === 46) ? slashAt - 1 : slashAt;
    const start = run >= 0 ? Math.min(nextWord(Math.max(at, run)), root) : root;
    const names = slashAt + (start === slashAt && slash(slashAt + 1) ? 2 : 1), end = runStart[names] >= 0 ? chainEnd[names] : names;
    at = afterLine(text, end > names && slash(end) ? end + 1 : end);
    found(start, at);
  }
}

// The file names text.matchAll finds with /(?:[a-z]:[\\/]|[\\/]{2}|[\\/])?(?:NAME+[\\/])*NAME+\.[a-z][a-z\d]{0,15}
// (?::\d+(?::\d+)?|#L\d+(?:C\d+)?)?/giu: each chain with an extension holds one, from the root just before the chain
// (C:\, \\, \) or else its first place from here, to the end of its last extension and a line number.
function fileNames(text: string, { files }: NameParts, found: (start: number, end: number) => void) {
  const is = classes(), slash = (at: number) => is[text.charCodeAt(at)] & SLASH;
  for (let next = 0, at = 0; next < files.length; next += 2) {
    const chain = files[next], dot = files[next + 1], near = slash(chain - 1) ? chain - 1 : chain;
    const root = near === chain ? chain : slash(chain - 2) ? chain - 2 : text[chain - 2] === ':' && is[text.charCodeAt(chain - 3)] & LETTER ? chain - 3 : near;
    const start = root >= at ? root : Math.max(at, near);
    if (start >= dot) continue;
    at = afterLine(text, endOf(text, dot, EXTENSION));
    found(start, at);
  }
}

const trimEnd = (text: string, chars: string) => { let end = text.length; while (end && chars.includes(text[end - 1])) end--; return end < text.length ? text.slice(0, end) : text; };
// How many more of the first bracket of a pair than of the second the target holds.
function unclosed(target: string, pair: string) {
  let open = 0;
  for (let at = 0; at < target.length; at++) open += target[at] === pair[0] ? 1 : target[at] === pair[1] ? -1 : 0;
  return open;
}
// The target without the closing brackets at its end that nothing in it opens: "a(b))" → "a(b)".
function closed(target: string, pairs: string[]) {
  for (const pair of pairs) {
    if (target[target.length - 1] !== pair[1]) continue;
    let end = target.length;
    for (let extra = -unclosed(target, pair); extra > 0 && target[end - 1] === pair[1]; extra--) end--;
    target = target.slice(0, end);
  }
  return target;
}
// How many unmatched openers start a file name: its pattern ends at the extension, before closing punctuation, while
// a balanced name like (draft).html keeps its own.
function openers(target: string) {
  if (target[0] !== '(' && target[0] !== '[') return 0;
  let round = unclosed(target, '()'), square = unclosed(target, '[]');
  for (let skip = 0; ; skip++) {
    if (target[skip] === '(' && round > 0) round--;
    else if (target[skip] === '[' && square > 0) square--;
    else return skip;
  }
}

// Most targets are told by their first character, or by holding no ".", without a pattern.
const isWeb = (target: string) => 'hwHW'.includes(target[0]) && /^(?:https?:\/\/|www\.)/i.test(target);
const isAddress = (target: string) => isWeb(target) || 'fF'.includes(target[0]) && /^file:\/\//i.test(target);
const FILE_END = /\.[a-z][a-z\d]{0,15}(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)?$/i, BARE_NAME = /^(?:\.{1,2}|~|[\p{L}_][\p{L}\p{N}_.-]*)$/u;

export function findLinkCandidates(text: string, includeDirectories = false): LinkCandidate[] {
  const links: LinkCandidate[] = [], taken = new Uint8Array(text.length), is = classes();
  const add = (start: number, end: number, target: string) => {
    if (target.length > 4096) return;
    for (let at = start; at < end; at++) if (taken[at]) return;
    for (let at = start; at < end; at++) taken[at] = 1;
    links.push({ start, end, target });
  };
  // A bare name (docs, LICENSE) is a path only inside code ticks (not in prose quotes or brackets); in prose quotes such as 「…」 it is an ordinary phrase.
  const looksLikeLink = (value: string, bareName = false) => includeDirectories && (value.includes('/') || value.includes('\\'))
    || value.includes('.') && FILE_END.test(value) || isAddress(value) || includeDirectories && bareName && BARE_NAME.test(value);
  markdownLinks(text, (start, end, target) => { if (looksLikeLink(target)) add(start, end, target); });
  quotedWords(text, (start, end, quote) => {
    const target = text.slice(start, end);
    if (looksLikeLink(target, quote === '`')) add(start, end, target);
  });
  for (const match of text.matchAll(/(?:https?:\/\/|file:\/\/|www\.)[^\s<>"'`，。；！？]+/gi)) {
    const target = closed(trimEnd(match[0], '.,;，。；'), ['()', '[]', '{}']);
    add(match.index, match.index + target.length, target);
  }
  // Codex renders file references as "label (relative/path.html)". Treat the
  // surrounding punctuation as a delimiter, including paths containing spaces.
  const beside = (at: number) => { const kinds = is[text.charCodeAt(at)]; return kinds & (NAME | SLASH) && !(kinds & APART); };
  for (const match of text.matchAll(/\(((?:[^()\r\n]|\([^()\r\n]*\))+)\)|\[([^\[\]\r\n]+)\]|（([^（）\r\n]+)）/g)) {
    const target = match[1] ?? match[2] ?? match[3], end = match.index + match[0].length;
    // Parentheses and brackets may also be part of a directory or filename.
    if (match[3] === undefined && (beside(match.index - 1) || beside(end))) continue;
    if (looksLikeLink(target)) add(match.index + 1, end - 1, target);
  }
  // The reading view also reveals directories. Keep one detector for both views, and let explicit roots win over
  // the filename fallback (in particular, retain both leading slashes of a UNC path).
  const parts = nameParts(text);
  if (includeDirectories) {
    pathNames(text, parts, (start, end) => {
      const target = closed(trimEnd(text.slice(start, end), '.,;'), ['()', '[]']);
      if (target.length > 1 || target === '/') add(start, start + target.length, target);
    });
  }
  fileNames(text, parts, (start, end) => {
    const path = text.slice(start, end), skip = openers(path);
    add(start + skip, end, path.slice(skip));
  });
  return links.sort((a, b) => a.start - b.start);
}

export function findPathCandidates(text: string, literal = false) {
  // Inline code has already lost its backticks after Markdown parsing; retain its path-with-spaces boundary.
  const offset = literal && !/[`\r\n]/.test(text) ? 1 : 0;
  const links = findLinkCandidates(offset ? `\`${text}\`` : text, true).filter(link => !isWeb(link.target));
  if (offset) for (const link of links) { link.start -= offset; link.end -= offset; }
  return links;
}

// Each UTF-16 index maps to an actual terminal cell, including wide Chinese
// characters, emoji and links wrapped across several screen rows.
export function readLogicalLine(buffer: IBuffer, cols: number, lineNumber: number) {
  let start = lineNumber - 1;
  let end = start;
  while (start > 0 && buffer.getLine(start)?.isWrapped && lineNumber - start < 40) start--;
  while (buffer.getLine(end + 1)?.isWrapped && end - start < 40) end++;
  let text = '';
  const starts: IBufferCellPosition[] = [];
  const ends: IBufferCellPosition[] = [];
  for (let row = start; row <= end; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const length = line.translateToString(row === end).length;
    let rowLength = 0;
    for (let col = 0; col < Math.min(line.length, cols) && rowLength < length; col++) {
      const cell = line.getCell(col);
      if (!cell || cell.getWidth() === 0) continue;
      // A wide glyph can leave one empty padding cell at the wrap boundary.
      if (row < end && col === cols - 1 && !cell.getChars()) continue;
      const chars = cell.getChars() || ' ';
      text += chars;
      rowLength += chars.length;
      for (let i = 0; i < chars.length; i++) {
        starts.push({ x: col + 1, y: row + 1 });
        ends.push({ x: col + Math.max(1, cell.getWidth()), y: row + 1 });
      }
    }
  }
  return { text, starts, ends };
}

export function createTerminalLinkProvider(terminal: Terminal, activate: (event: MouseEvent, target: string) => void, hover: (event: MouseEvent, target: string) => void, leave: () => void): ILinkProvider {
  return { provideLinks(lineNumber, callback) {
    const { text, starts, ends } = readLogicalLine(terminal.buffer.active, terminal.cols, lineNumber);
    callback(findLinkCandidates(text).flatMap(link => {
      const start = starts[link.start];
      const end = ends[link.end - 1];
      return start && end && start.y <= lineNumber && end.y >= lineNumber
        ? [{ text: link.target, range: { start, end }, activate, hover, leave }] : [];
    }));
  } };
}
