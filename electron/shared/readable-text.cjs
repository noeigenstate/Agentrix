// How a text someone else wrote is shown to the owner who has to approve it.
// Control, direction and invisible characters would hide or reorder what is read, so they are written out. An emoji keeps the mark that
// draws it in colour.
const HIDDEN = /(?!(?<=\p{Extended_Pictographic})[\ufe0e\ufe0f]|(?<=[#*\d])\ufe0f\u20e3|[\t\n])[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029\ufff9-\ufffb]/gu;
const written = mark => { const code = mark.codePointAt(0).toString(16); return code.length > 4 ? `\\u{${code}}` : '\\u' + code.padStart(4, '0'); };
// A name or a path is one line: its breaks and tabs are written out too, so it can never look like two.
const oneLine = text => text.replace(HIDDEN, written).replaceAll('\n', '\\n').replaceAll('\t', '\\t');
// Over 10 blank lines or 200 blanks would push what follows out of sight: a … stands in their place, on a line of its own or inside its line.
const BLANK = '[\\t\\p{Zs}\\u2800]', BLANKS = `${BLANK}{201,}`;
const IN_TEXT = new RegExp(`(?:^|\\r?\\n)(?:${BLANK}*\\r?\\n){11,}|${BLANKS}|\\r?\\n|${HIDDEN.source}`, 'gu');
const IN_LINE = new RegExp(`${BLANKS}|[\\t\\n]|${HIDDEN.source}`, 'gu');
// Where a text is cut stands a … line. SIDE: how many lines a text that has too many keeps on each side of it.
const GAP = '\n…\n', SIDE = 200;
// A text as it is shown, and each place where that differs from what was written: [at, length written, length shown, characters left out].
// mark: what begins each further row of the text.
function draw(text, mark = '', line = false) {
  const changes = [], shown = text.replace(line ? IN_LINE : IN_TEXT, (match, at) => {
    const run = match.length > 2, out = !run ? !line && match.endsWith('\n') ? '\n' + mark : line && '\t\n'.includes(match) ? oneLine(match) : written(match)
      : !match.includes('\n') ? '…' : (at ? '\n' : '') + '…' + (at + match.length < text.length ? '\n' + mark : '');
    if (out !== match) changes.push([at, match.length, out.length, run ? match.length : 0]);
    return out;
  });
  const drawn = shorten(shown, changes, mark);
  return { ...drawn, mark, size: text.length, left: drawn.changes.reduce((sum, change) => sum + change[3], 0) };
}
// What is left out between the first and the last lines is one change more, which takes in those inside it.
function shorten(text, changes, mark) {
  let first = -1, last = text.length - (text.endsWith('\n' + mark) ? mark.length + 1 : 0);
  for (let line = 0; line < SIDE; line++) {
    first = text.indexOf('\n', first + 1); last = text.lastIndexOf('\n', last - 1);
    if (first < 0 || last <= first) return { text, changes };
  }
  const from = placeOf(changes, first, false), to = placeOf(changes, last + 1 + mark.length, true), size = to.at - from.at;
  return { text: text.slice(0, from.shown) + GAP + mark + text.slice(to.shown),
    changes: [...changes.filter(([at]) => at < from.at), [from.at, size, GAP.length + mark.length, size], ...changes.filter(([at]) => at >= to.at)] };
}
// Where a place in the shown text is in the written one, never inside a change: before it, or after it for the end of a cut.
function placeOf(changes, place, after) {
  let shift = 0, left = 0;
  for (const [at, size, width, out] of changes) {
    if (place <= at + shift) break;
    if (place < at + shift + width) return after ? { shown: at + shift + width, at: at + size, left: left + out } : { shown: at + shift, at, left };
    shift += width - size; left += out;
  }
  return { shown: place, at: place - shift, left };
}
// A text over the limit keeps its beginning and its end around a … line; the row after the cut gets its mark. left: how many characters of
// the written text are left out.
function cut({ text, changes, mark, left }, limit, gap = GAP) {
  if (text.length <= limit) return { text, left };
  const side = Math.floor((limit - gap.length - mark.length) / 2), from = placeOf(changes, side, false), to = placeOf(changes, text.length - side, true);
  const start = text.slice(0, from.shown).replace(/[\ud800-\udbff]$/, ''), end = text.slice(to.shown).replace(/^[\udc00-\udfff]/, '');
  const halves = from.shown - start.length + text.length - to.shown - end.length;
  return { text: start + gap + mark + end, left: from.left + to.at - from.at + left - to.left + halves };
}
const cutMiddle = (text, limit, mark) => cut(draw(text, mark), limit);
const cutLine = (text, limit) => cut(draw(text, '', true), limit, '…');

// Our own secrets are all that is masked for the owner: a pattern would hide what is approved. Steps also lose the values of the variables
// named like a secret. An approval card gives an empty env: such a value can be a plain folder, and masking it would hide what is approved.
const SECRET_NAME = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?|AUTH|CAPABILITY)(?:_|$)/i;
function secretCleaner({ env, sessionKey, controlCapability }) {
  const named = Object.entries(env || process.env).filter(([name]) => SECRET_NAME.test(name)).map(([, value]) => value);
  const secrets = [...named, sessionKey, controlCapability].filter(value => typeof value === 'string' && value.length >= 8).sort((a, b) => b.length - a.length);
  return text => secrets.reduce((cleaned, secret) => cleaned.replaceAll(secret, '<secret>'), text);
}

// The words of a question or a form, which stand in the window themselves. The limits only stop what no one would write. left: all they leave out.
const WORDS = { line: 2000, label: 1000, text: 16000 };
function createReader(clean = value => value) {
  const read = shorten => (text, limit) => {
    if (typeof text !== 'string') return text;
    const shown = shorten(clean(text), limit);
    reader.left += shown.left;
    return shown.text;
  }, reader = { left: 0, text: read((text, limit = WORDS.text) => cutMiddle(text, limit)), line: read((text, limit = WORDS.line) => cutLine(text, limit)) };
  return reader;
}
// Labels that read the same are told apart by a number.
function numbered(labels) {
  const taken = new Set(labels);
  return labels.map(label => {
    if (labels.indexOf(label) === labels.lastIndexOf(label)) return label;
    let number = 1;
    while (taken.has(`${label} (${number})`)) number++;
    taken.add(`${label} (${number})`);
    return `${label} (${number})`;
  });
}
// An agent's options as they are shown, the very same ones where nothing had to change; and the agent's own words for the one that was picked.
function optionsOf(options, read) {
  const labels = numbered(options.map(option => read.line(option?.label, WORDS.label)));
  const shown = options.map((option, index) => {
    const description = read.text(option?.description);
    return labels[index] === option?.label && description === option?.description ? option : { ...option, label: labels[index], description };
  });
  return shown.every((option, index) => option === options[index]) ? options : shown;
}
const ownLabel = (options, shown, label) => options?.[shown.findIndex(option => option?.label === label)]?.label ?? label;

// What Agentrix states on a card, a line each. An agent's words in a statement stand in quotation marks on one line with their blanks
// collapsed, and hold no such mark of their own, so none reads as a sentence of ours.
const FACTS_LIMIT = 64000;
function quoted(label, words, limit = Infinity) {
  const { text, left } = cutLine(words.replace(new RegExp(`(?:${BLANK}|[\\r\\n])+`, 'gu'), ' ').trim().replace(/[“„‟]/g, '‘').replace(/[”＂]/g, '’'), limit);
  return { text: `${label}“${text}”`, left };
}
// The statements, then one for all that is left out, then the agent's reason, which can be long. Null when they are too long to show: they
// are never cut.
function statementsOf(facts, left, say, reason) {
  const rows = facts.filter(Boolean).map(fact => typeof fact === 'string' ? cutLine(fact, Infinity) : fact);
  const lost = rows.reduce((sum, row) => sum + row.left, left + (reason ? reason.left : 0));
  const lines = [...rows.map(row => row.text), lost && say('下面的内容太长，省略了 {count} 个字符，省略处用 … 标出。').replace('{count}', lost), reason && reason.text].filter(Boolean);
  return lines.join('\n').length > FACTS_LIMIT ? null : lines;
}

// A card's preview is made of pieces: words, or [head, words, mark] where the head (a field's name, a change's mark) stays however short the
// words get and the mark begins each further line of them, so words of several lines never look like two pieces. A path is a piece of one line.
const NAMES_LIMIT = 64000, NAME_LIMIT = 1000, SHORT = 24, INSIDE = '  ';
// Masked a text at a time, before JSON escapes it: two names that are masked alike stay two fields.
const jsonOf = (value, clean) => Array.isArray(value) ? `[${value.map(entry => jsonOf(entry, clean)).join()}]`
  : value && typeof value === 'object' ? `{${Object.entries(value).map(([name, entry]) => `${JSON.stringify(clean(name))}:${jsonOf(entry, clean)}`).join()}}`
  : JSON.stringify(typeof value === 'string' ? clean(value) : value) ?? 'null';
// A piece for each field a call was given. A value is masked with its name too, which can tell a password.
const fieldsOf = (given, clean) => Object.entries(given).map(([name, value]) => {
  const head = oneLine(clean(name)) + ': ', line = clean(head + (typeof value === 'string' ? clean(value) : jsonOf(value, clean)));
  return line.startsWith(head) ? [head, line.slice(head.length)] : ['', line];
});
// The fields a card does not tell yet. words: the names of those it shows where they hold text; others: the names of those it tells some other way.
const untold = (given, words, others = []) => Object.fromEntries(Object.entries(given)
  .filter(([name, value]) => value != null && !others.includes(name) && !(words.includes(name) && [value].flat().every(entry => typeof entry === 'string'))));
const lineRow = text => ['', text, '', true];
// The rows of a change that go (- ) or come (+ ).
const changeRow = (mark, text) => [mark, text.replace(/\r?\n$/, ''), mark];
// Rows too many to name each: the first and the last ones stay, around a … line. The two ends of what is left out, equal where nothing is.
function shownOf(rows) {
  let first = 0, last = rows.length, space = NAMES_LIMIT - 2;
  if (rows.reduce((sum, { text }) => sum + text.length + 1, -1) <= NAMES_LIMIT) return [last, last];
  for (;;) {
    const front = first <= rows.length - last;
    space -= rows[front ? first : last - 1].text.length + 1;
    if (space < 0) return [first, last];
    if (front) first++; else last--;
  }
}
// The pieces within the limit together: the short ones stand whole and the long ones are cut to one length. Words that are all there is stand
// as they were written. left: how many of the agent's characters are left out; a change's mark and a field's ": " are ours.
const MANY_BLANKS = new RegExp(BLANKS, 'u');
function fit(entries, limit) {
  const pieces = entries.map(entry => {
    const [head, words, mark = INSIDE, line = false] = Array.isArray(entry) ? entry : ['', entry, entries.length > 1 ? INSIDE : ''];
    const inside = head.length > NAME_LIMIT || MANY_BLANKS.test(head), drawn = draw(inside ? head + words : words, mark, line);
    return { head: inside ? '' : head, drawn, gap: line ? '…' : GAP, size: drawn.size + (inside || !head || head === mark ? 0 : head.length - 2) };
  });
  const sizes = pieces.map(({ head, drawn }) => head.length + drawn.text.length + 1);
  let room = limit + 1, longest = limit, rest = pieces.length;
  for (const size of [...sizes].sort((a, b) => a - b)) {
    if (size * rest > room) { longest = Math.floor(room / rest) - 1; break; }
    room -= size; rest--;
  }
  const rows = pieces.map(({ head, drawn, gap }) => {
    const { text, left } = cut(drawn, Math.max(longest - head.length, SHORT), gap);
    return { text: head + text, left };
  });
  const [first, last] = shownOf(rows);
  if (last > first) rows.splice(first, last - first, { text: '…', left: pieces.slice(first, last).reduce((sum, piece) => sum + piece.size, 0) });
  return { text: rows.map(row => row.text).join('\n'), left: rows.reduce((sum, row) => sum + row.left, 0) };
}

module.exports = { WORDS, NAMES_LIMIT, oneLine, cutMiddle, secretCleaner, createReader, numbered, optionsOf, ownLabel, quoted, statementsOf, jsonOf, fieldsOf, untold, lineRow, changeRow, fit };
