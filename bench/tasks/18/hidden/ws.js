// Chapter 13: paragraphs as a word processor of the 8-bit days kept them.
import { about, breaks, bytesOf, cutShort, data, docOf, file, holds, LATIN, measures, meta, name, paper, para, point, range, reads, rounds, sound, tooMuch,
  WILD } from './kit.js';

const START = '.ws 1\r\n';
const fits = (letter) => /[\n\t -~\u00a0-\u00ff]/.test(letter);
const plain = (text) => [...text].map((letter) => (fits(letter) ? letter : '?')).join('');

// Rules 13.8 to 13.10 for one paragraph whose letters all fit.
function paragraph(runs) {
  const letters = runs.flatMap(({ text, bold, italic }) => [...text].map((letter) => ({ letter, bold, italic })));
  const made = [], now = { bold: false, italic: false };
  const add = (one) => {
    for (const [style, byte] of [['bold', 0x02], ['italic', 0x19]]) {
      if (one[style] !== now[style]) made.push(byte);
      now[style] = one[style];
    }
    const code = one.letter.charCodeAt(0);
    if (one.letter === '\n') made.push(0x0b);
    else if (code >= 0xa0 || (one.letter === '.' && made.length === 0)) made.push(0x1b, code, 0x1c);
    else made.push(code > 0x20 ? { code } : code);
  };
  let used = 0;
  for (let at = 0; at < letters.length;) {
    if (letters[at].letter === '\n') {
      add(letters[at]);
      at += 1;
      used = 0;
      continue;
    }
    const isSpace = (index) => letters[index]?.letter === ' ', goes = (index) => index < letters.length && letters[index].letter !== '\n';
    let end = at;
    while (goes(end) && !isSpace(end)) end += 1;
    const bare = end - at;
    while (isSpace(end)) end += 1;
    if (used && used + bare > 65) {
      made.push(0x8d, 0x0a);
      used = 0;
    }
    letters.slice(at, end).forEach(add);
    used += end - at;
    at = end;
  }
  return made.map((one, at) => (typeof one === 'number' ? one : one.code | (typeof made[at + 1] === 'object' ? 0 : 0x80)));
}

export function written({ title, author, created, blocks }) {
  const words = (text) => [...text].map((letter) => (letter >= '\xa0' ? [0x1b, letter, 0x1c] : letter));
  const body = bytesOf(START, title ? ['.ti ', words(title), '\r\n'] : [], author ? ['.au ', words(author), '\r\n'] : [], created ? `.da ${created}\r\n` : '',
    blocks.map(({ role, runs }) => [role === 'body' ? '' : `.ro ${role}\r\n`, paragraph(runs), '\r\n']));
  return bytesOf(body, new Uint8Array(128 - (body.length % 128)).fill(0x1a));
}

point(import.meta.url, ['ws'],
  '[1.5, 2.3, 13.1, 13.2, 13.3, 13.4, 13.5, 13.6] ws: high bits, soft ends and filled spaces vanish, styles end with the paragraph, and stray bytes are found',
  ({ codec, r }) => {
  reads(codec, file(
    START, '.ti Caf\x1b\xe9\x1c  x \r\n.da 2000-02-29\r\n', 'Pape\xf2\xa0\xa0 o\xee \x8d\nlin\xe5\r\n', '.RO quote\r\n.AU  me\r\n',
    '\x02\x02a\x02b\x19c\x02d\r\ne\x19\x19f\r\n', '\r\n.ro head\r\n\r\n',
    'x\x8d\n.y\x0b.z\x8d\n\x8d\n\x0f\x1b.\x1c\x1b\xa0\x1c\x1b\xff\x1c\t~\xfe\xa1\x0b\r\n', ' .no command\r\n',
    '\x1b.\x1cti no command\r\n', '.ro quote\r\nthe \x02last\x02\x1a\r\n\x07\xff.da never\r\n',
  ), docOf(
    meta('Café  x', 'me', '2000-02-29'), paper('body', ['Paper on line']), paper('quote', ['a'], ['b', 'b'], ['c', 'bi'], ['d', 'i']), paper('body', ['ef']), paper('body'), paper('head'),
    paper('body', ['x.y\n.z\xa0.\xa0ÿ\t~~!\n']), paper('body', [' .no command']), paper('body', ['.ti no command']), paper('quote', ['the '], ['last', 'b']),
  ));
  reads(codec, file(START), docOf(meta()), 'only the first line');
  reads(codec, file(START, 'a\r\n\x02\x8d\n\xa0'), docOf(meta(), paper('body', ['a'])), 'no text, no paragraph');
  rounds((nth, note) => {
    const made = range(0, 3).map(() => para(r, { letters: 'abc .~!' })), high = (letter) => (letter !== ' ' && r.chance(0.3) ? String.fromCharCode(letter.charCodeAt(0) | 0x80) : letter);
    const noise = () => r.pick(['', '', '', '\xa0', '\x8d\n', '\x02\x02', '\x19\xa0\x19', '\x8d\n\xa0\xa0']);
    const text = made.map(({ role, runs }) => `${role === 'body' ? '' : `.ro ${role}\r\n`}\x02\x02${runs.map(({ text: words, bold, italic }) => {
      const marks = `${bold ? '\x02' : ''}${italic ? '\x19' : ''}`;
      return `${marks}${[...words].map((letter) => high(letter) + noise()).join('')}${marks}`;
    }).join('')}\r\n`);
    reads(codec, file(START, text, r.pick(['', '\x1a', '\x1a\x1a\n'])), docOf(meta(), ...made), note);
  });

  breaks(codec, [
    ['another version', 'UNSUPPORTED', '.ws ▲2\r\na\r\n'],
    ['version 10', 'UNSUPPORTED', '.ws ▲10\r\na\r\n'],
    ['another first line', 'SYNTAX', '▲.wx 1\r\na\r\n'],
    ['a version that is no number', 'SYNTAX', '▲.ws x\r\na\r\n'],
    ['a first line without 0D', 'SYNTAX', '▲.ws 1\na\r\n'],
    ['a hard end without its line feed', 'SYNTAX', START, 'ab▲\rcd\r\n'],
    ['a soft end without its line feed', 'SYNTAX', START, 'ab ▲\x8dcd\r\n'],
    ['a line feed alone', 'SYNTAX', START, 'ab\r\n▲\ncd\r\n'],
    ['a character of its own below A0', 'SYNTAX', START, 'a▲\x1b\x41\x1cb\r\n'],
    ['a character of its own not closed', 'SYNTAX', START, 'a▲\x1b\xe9b\r\n'],
    ['7F', 'SYNTAX', START, 'a▲\x7f\r\n'], ['80', 'SYNTAX', START, 'a▲\x80\r\n'], ['9F', 'SYNTAX', START, 'a▲\x9f\r\n'], ['FF', 'SYNTAX', START, 'a▲\xff\r\n'],
    ['a day there never was', 'SYNTAX', START, 'a\r\n▲.da 2100-01-01\r\n'],
    ['an unknown role', 'SYNTAX', START, '▲.ro title\r\na\r\n'],
    ['a high bit in a command', 'SYNTAX', START, '.ti ab▲\xe3\r\na\r\n'],
    ['a tab in a comment', 'SYNTAX', START, '..a▲\tb\r\n'],
    ['the end byte in a command', 'SYNTAX', START, '.ti a▲\x1a\r\n'],
    ['a character of its own in a command', 'SYNTAX', START, '.ti a▲\x1b\x41\x1c\r\n'],
  ]);
  cutShort(codec, bytesOf(START, '.ti abc\r\n'), [0, 1, 4, 5, 6, ...range(8, 16)]);
  for (const open of ['a\r', 'a \x8d', 'a\x1b', 'a\x1b\xe9', '.ti a\x1b']) cutShort(codec, bytesOf(START, open), [START.length + open.length]);
});

point(import.meta.url, ['ws'], '[1.12, 2.4, 13.7, 13.8, 13.9, 13.10] ws: written lines end softly after 65 characters, and a word ends with its high bit set', ({ codec, r }) => {
  const word = (count) => 'w'.repeat(count);
  for (const [note, ...blocks] of [
    ['nothing'], ['ab c', paper('body', ['ab c'])], ['points', paper('head', ['...']), paper('body', ['.a', 'b']), paper('body', ['\n.b'])],
    ['points before blanks', paper('body', ['.']), paper('body', ['. a']), paper('body', ['.\n.']), paper('body', ['.\t']), paper('body', ['.é']), paper('body', ['.'], ['a', 'b']), paper('body', ['. ', 'i'])],
    ['65 and 66', paper('body', [`${word(60)} ${word(4)} x`]), paper('body', [`${word(60)} ${word(5)} x`])], ['long words', paper('body', [`${word(70)} ${word(70)}   ${word(2)}`])],
    ['spaces that hang over', paper('body', [`${word(64)}     a${' '.repeat(70)}b`])], ['spaces first', paper('body', [`${' '.repeat(66)}a`]), paper('body', [`  ${word(63)} a\n  ${word(64)} a`])],
    ['styles at a soft end', paper('body', [`${word(40)} `], [`${word(20)} ${word(5)}`, 'b'], [word(5), 'i'], [` ${word(60)} `, 'bi'], [`${word(6)}é\xa0`])],
    ['a word in three styles', paper('quote', [`${word(50)} ab`], [word(10), 'b'], ['cdef gh', 'i'])], ['words of one letter', paper('body', ['a '.repeat(99)])],
  ]) holds(codec, docOf(meta('T', 'é.'), ...blocks), written(docOf(meta('T', 'é.'), ...blocks)), { note });
  for (const count of range(117, 121)) {
    const doc = docOf(meta(), paper('body', [word(count)]));
    holds(codec, doc, written(doc), { note: `${count + 9} bytes to fill up` });
  }
  rounds((nth, note) => {
    const letters = `${LATIN}     \n\t\xa0`, doc = docOf(about(r, LATIN), ...r.some(r.int(0, 4), () => para(r, { letters, longest: 120 })));
    holds(codec, doc, written(doc), { note });
  });
});

point(import.meta.url, ['ws'], '[1.8, 1.9, 1.11, 13.4, 13.6, 13.8] ws: characters it cannot hold become question marks, and commands it does not know are told at their point', ({ codec, r }) => {
  reads(codec, file(
    START, '▼.. a remark\r\n▼.op\r\n.ti One\r\n▼.ti Two\r\n.au \r\n▼.title\r\n▼.\r\n▼.pl 66\r\n', '▼.ro head\r\n.ro quote\r\na▼\x01b\r\n',
    '▼.1a x\r\nc▼\x1c▼\x00\x02▼\x1f\r\n', '▼.ro quote\r\n▼.zz\r\n',
  ), docOf(meta('One'), paper('quote', ['ab']), paper('body', ['c'])));
  reads(codec, file(START, '.ro head\r\na\r\n▼.ro body\r\n\x02\xa0\x1a'), docOf(meta(), paper('head', ['a'])), 'a role for nothing');

  const tell = (doc) => {
    const losses = [], left = structuredClone(doc);
    for (const key of ['title', 'author']) {
      left[key] = plain(doc[key]);
      if (left[key] !== doc[key]) losses.push(['CHANGED', key]);
    }
    left.blocks = doc.blocks.filter(({ kind }) => kind === 'para').map(({ kind, role, runs }) => ({ kind, role, runs: runs.map((run) => ({ ...run, text: plain(run.text) })) }));
    doc.blocks.forEach((block, index) => {
      if (block.kind !== 'para') losses.push(['DROPPED', `blocks[${index}]`]);
      else if (block.runs.some(({ text }) => plain(text) !== text)) losses.push(['CHANGED', `blocks[${index}].runs`]);
    });
    return { losses, left };
  };
  const hand = docOf(meta('€ 100', '\u0085\xa0', '1999-09-09'), sound(1, 1, 8, []), paper('body', ['a😀b'], ['語', 'i'], ['c €', 'b']), data('a', null), paper('head', ['é']));
  const left = docOf(meta('? 100', '?\xa0', '1999-09-09'), paper('body', ['a?b'], ['?', 'i'], ['c ?', 'b']), paper('head', ['é']));
  holds(codec, hand, written(left), { left, losses: [['CHANGED', 'title'], ['CHANGED', 'author'], ['DROPPED', 'blocks[0]'], ['CHANGED', 'blocks[1].runs'], ['DROPPED', 'blocks[2]']] });
  rounds((nth, note) => {
    const letters = `${WILD}\n\t`, doc = docOf(about(r), ...r.some(3, () => para(r, { letters, longest: 70 })), data('a', null)), { losses, left: kept } = tell(doc);
    holds(codec, doc, written(kept), { losses, left: kept, note });
  });

  const many = docOf(meta(), paper('body', [name(r, LATIN, 20)]), paper('body'), paper('head', ['a b c']));
  measures(codec, written(many), { blocks: 3, units: 5 + many.blocks[0].runs[0].text.length });
  tooMuch(codec, bytesOf(START, '\r\n'.repeat(10001)), undefined, 'ten thousand paragraphs and one');
});
