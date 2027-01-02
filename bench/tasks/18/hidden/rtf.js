// Chapter 12: paragraphs as groups and control words.
import { about, breaks, bytesOf, cutShort, data, docOf, file, holds, measures, meta, name, paper, para, picture, point, range, reads, rounds, table, column,
  tooMuch, WILD } from './kit.js';

// Rule 12.11.
const spelled = (text) => range(0, text.length).map((at) => {
  const letter = text[at], code = text.charCodeAt(at);
  if ('\\{}'.includes(letter)) return `\\${letter}`;
  if (letter === '\n') return '\\line ';
  if (letter === '\t') return '\\tab ';
  if (code < 0x7f) return letter;
  return code < 0x100 ? `\\'${code.toString(16)}` : `\\u${code} `;
}).join('');
export function written({ title, author, created, blocks }) {
  const info = [title && `{\\title ${spelled(title)}}`, author && `{\\author ${spelled(author)}}`,
    created ? `{\\creatim\\yr${Number(created.slice(0, 4))}\\mo${Number(created.slice(5, 7))}\\dy${Number(created.slice(8))}}` : ''].join('');
  const lines = blocks.map(({ role, runs }) => {
    const text = runs.map(({ text: words, bold, italic }) => (bold || italic ? `{${bold ? '\\b' : ''}${italic ? '\\i' : ''} ${spelled(words)}}` : spelled(words))).join('');
    return `\\pard\\s${['body', 'head', 'quote'].indexOf(role)} ${text}\\par\n`;
  });
  return bytesOf(`{\\rtf1\\ansi\\uc0\n${info && `{\\info${info}}\n`}${lines.join('')}}\n`);
}

const rtf = (...pieces) => ['{\\rtf1', pieces, '}'];

point(import.meta.url, ['rtf'],
  '[1.5, 2.3, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 12.7, 12.8] rtf: styles last until their group ends, fallbacks are counted from nought, and broken text is found',
  ({ codec }) => {
  reads(codec, file(rtf(
    '\\ansi\\ansicpg1252\\deff0\\deflang1033\\viewkind4 Hel\r\nlo \\b bold\\i both\\b0 thin\\plain  plain\\par',
    '\\s1\\b2{\\b0\\i not}{\\i0 b}\\b b{\\s2 2}\\par\\pard\\par still\\b0\\\n\\s2 x\\pard y\\\r{\\s2 {\\s1 {\\s0 a}}\\par}\\s b\\par',
    "{\\uc1\\u8364 ?\\u8364\\'80\\u8364\\\\\\u8364{?}\\u8364\\tab ?}\\u8364 ?\\par",
    "\\uc2\\u8364 ab\\u8364 a\\tab b\\u-10179 a\\'20\\u-8704 cdef\\uc0\\u55357 \\u56832 \\u0065 \\u-4051 \\par",
    "\\'e9\\'C9\\'80\xe9\x85\t\\~\\_\\-\\line\\{\\}\\\\\\emdash\\endash\\lquote\\rquote \\ldblquote  \\rdblquote\\bullet\\par",
    '{\\b a}{\\b b}\\b\\b0{\\i }c\\i{\\plain d}e',
  ), ' \r\n \n'), docOf(
    meta(), paper('body', ['Hello '], ['bold', 'b'], ['both', 'bi'], ['thin', 'i'], [' plain']),
    paper('head', ['not', 'i'], ['bb2', 'b']), paper('body'), paper('body', ['still', 'b']), paper('body', ['xy']), paper('quote', ['a']), paper('body', ['b']),
    paper('body', ['€€€€?€\t?€?']), paper('body', ['€€\tb😀ef😀A\uf02d']),
    paper('body', ['éÉ\x80é\x85\t\xa0‑\n{}\\—–‘’“ ”•']), paper('body', ['ab', 'b'], ['cd'], ['e', 'i']),
  ));

  breaks(codec, [
    ['no group at the start', 'SYNTAX', '▲a', rtf()],
    ['a longer word', 'SYNTAX', '▲{\\rtfx1 a}'],
    ['version 2', 'UNSUPPORTED', '{▲\\rtf2 a}'],
    ['no version', 'UNSUPPORTED', '{▲\\rtf a}'],
    ['text after the end', 'SYNTAX', rtf('a'), '\r\n ▲\\par'],
    ['eleven digits', 'SYNTAX', rtf('▲\\b00000000001 a')],
    ['another character set', 'UNSUPPORTED', rtf('\\ansi▲\\mac a')],
    ['a count below nought', 'SYNTAX', rtf('▲\\bin-1 a')],
    ['\\u without a number', 'SYNTAX', rtf('▲\\u a')],
    ['\\u too large', 'RANGE', rtf('▲\\u65536 a')],
    ['\\u too small', 'RANGE', rtf('▲\\u-32769 a')],
    ['\\uc without a number', 'SYNTAX', rtf('▲\\uc a')],
    ['\\uc below nought', 'SYNTAX', rtf('▲\\uc-1 a')],
    ['no hexadecimal digits', 'SYNTAX', rtf("a▲\\'4g")],
    ['a star inside a group', 'SYNTAX', rtf('{\\b▲\\*\\x a}')],
    ['a control byte', 'SYNTAX', rtf('a▲\x07')],
    ['DEL', 'SYNTAX', rtf('a▲\x7f')],
    ['a control byte in digits', 'SYNTAX', rtf("a▲\\'1b")],
    ['a control byte as a number', 'SYNTAX', rtf('a▲\\u11 b')],
    ['a high half before a letter', 'SYNTAX', rtf('▲\\u55357 a')],
    ['a high half before another', 'SYNTAX', rtf('\\u55357 \\u56832 ▲\\u55357 \\u55357 \\u56832 ')],
    ['halves of two paragraphs', 'SYNTAX', rtf('▲\\u55357 \\par\\u56832 ')],
    ['a high half at the end', 'SYNTAX', rtf('a▲\\u-10179 ')],
    ['a low half alone', 'SYNTAX', rtf('a▲\\u56832 \\par')],
    ['the hundred and first group', 'LIMIT', '{\\rtf1', '{'.repeat(99), '▲{a', '}'.repeat(101)],
    ['text among the properties', 'SYNTAX', rtf('{\\info ▲x{\\title a}}')],
    ['a paragraph among the properties', 'SYNTAX', rtf('{\\info{\\title a}▲\\par}')],
    ['text in a day', 'SYNTAX', rtf('{\\info{\\creatim\\yr2000\\mo1▲-\\dy1}}')],
    ['half a day', 'SYNTAX', rtf('{\\info▲{\\creatim\\yr2000\\dy1}}')],
    ['a day there never was', 'SYNTAX', rtf('{\\info▲{\\creatim\\yr2100\\mo1\\dy1}}')],
    ['a high half at the end of a title', 'SYNTAX', rtf('{\\info{\\title a▲\\u55357 }}')],
  ]);
  reads(codec, bytesOf('{\\rtf1', '{'.repeat(99), 'a', '}'.repeat(100)), docOf(meta(), paper('body', ['a'])), 'a hundred groups');
  const whole = bytesOf(rtf("\\ansi{\\info{\\title \\u55357 \\u56832 }{\\creatim\\yr1999\\mo2\\dy3}}{\\*\\x y}\n\\b\\'e9\\u8364 \\{\\bin4 }}}}\\par"));
  cutShort(codec, whole, range(0, whole.length));
});

point(import.meta.url, ['rtf'], '[1.12, 2.3, 2.4, 12.11] rtf: written paragraphs stand on a line each, with a group for every style and one spelling for every character', ({ codec, r }) => {
  const all = [range(32, 127), range(128, 256), 0x3b1, 0x2014, 0xfffd, 0xffff].flat().map((code) => String.fromCodePoint(code)).join('');
  for (const [note, doc] of [
    ['nothing', docOf(meta())], ['every character', docOf(meta(`${all.slice(1, 190)}`, '{\\😀}', '2000-01-02'), paper('quote', [`\n\t${all}😀\u{10ffff}\n`]))],
    ['empty paragraphs and single styles', docOf(meta('', '', '1900-12-31'), paper('body'), paper('head', [' ', 'b'], [' 1 ', 'i'], ['-', 'bi'], ['2', ''], ['\n', 'i']), paper('quote'))],
  ]) holds(codec, doc, written(doc), { note });
  rounds((nth, note) => {
    const doc = docOf(about(r), ...r.some(r.int(0, 5), () => para(r)));
    holds(codec, doc, written(doc), { note });
  });
});

point(import.meta.url, ['rtf'],
  '[1.8, 1.9, 1.11, 12.4, 12.7, 12.9, 12.10] rtf: unknown words lose themselves, unknown groups everything in them, and bytes are skipped unread',
  ({ codec, r }) => {
  reads(codec, file(rtf(
    '▼{\\fonttbl{\\f0 Arial;}\\bin3 }}}{\\f1 X\\}}}▼{\\colortbl;\\red0;}▼{\\stylesheet{\\s0 Normal;}}', '{\\info {\\title {\\b A}\\u8364  B\\i c }{\\author \\emdash me} }', '\n',
    '{\\info▼{\\title again}▼{\\operator Me}{\\creatim\\yr2001\\mo02\\dy3\\hr4\\min5\\sec6}▼{\\creatim\\yr2001\\mo2\\dy3}▼{\\*\\company {C}}}',
    'a▼\\bin5 {{{\\x▼\\bin{▼\\B b}▼\\fs24 c▼\\s3 d▼\\|▼\\:▼\\page e\\par', '▼{\\*\\gen \\par}f{g▼\\pict h▼\\footnote}▼{\\footnote no {\\b}}▼{\\pict\\bin1 {}▼{\\header x}▼{\\footer x}{▼\\foo}',
  )), docOf(meta('A€ Bc', '—me', '2001-02-03'), paper('body', ['abcde']), paper('body', ['fgh'])));
  reads(codec, file(rtf('{\\info▼{\\title a\\par b}▼{\\author ', 'x'.repeat(201), '}}')), docOf(meta()), 'a title of two lines');

  const mixed = docOf(about(r), para(r), table('t', [column('A')]), para(r), data('a', null), picture(r)), left = { ...mixed, blocks: [mixed.blocks[0], mixed.blocks[2]] };
  holds(codec, mixed, written(left), { losses: [1, 3, 4].map((index) => ['DROPPED', `blocks[${index}]`]), left });

  const many = docOf(meta(), paper('body', ['ab'], ['😀', 'b']), paper('body'), paper('head', [name(r, WILD, 30), 'i']));
  measures(codec, written(many), { blocks: 3, units: 4 + many.blocks[2].runs[0].text.length });
  tooMuch(codec, bytesOf(rtf('\\par'.repeat(10001))), undefined, 'ten thousand paragraphs and one');
});
