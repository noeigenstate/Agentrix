// Chapter 14: paragraphs and files as the parts of a letter.
import { about, breaks, bytesOf, cutShort, data, docOf, file, fileName, holds, measures, meta, moment, name, noise, paper, para, picture, point, range, reads, rounds,
  tooMuch, utf, WILD } from './kit.js';

const lines = (...all) => all.flat(Infinity).map((line) => `${line}\r\n`).join('');
const base64 = (bytes) => Buffer.from(bytes).toString('base64');
const hex2 = (byte) => byte.toString(16).toUpperCase().padStart(2, '0');
const visible = (text) => /^[ -~]*$/.test(text);

// Rule 14.13.
function words(text) {
  if (visible(text) && !text.includes('=?')) return text;
  const pieces = [];
  let size = Infinity;
  for (const letter of text) {
    const { length } = utf(letter);
    if (size + length > 45) {
      pieces.push('');
      size = 0;
    }
    pieces[pieces.length - 1] += letter;
    size += length;
  }
  return pieces.map((piece) => `=?UTF-8?B?${base64(utf(piece))}?=`).join('\r\n ');
}

// Rule 14.14 for one line of a paragraph.
function soft(line) {
  const bytes = utf(line), made = [''];
  bytes.forEach((byte, at) => {
    const last = at === bytes.length - 1, asIs = (byte > 0x20 && byte < 0x7f && byte !== 0x3d) || ((byte === 0x20 || byte === 9) && !last);
    const text = asIs ? String.fromCharCode(byte) : `=${hex2(byte)}`;
    if (made.at(-1).length + text.length > (last ? 64 : 63)) {
      made[made.length - 1] += '=';
      made.push('');
    }
    made[made.length - 1] += text;
  });
  return made;
}

const BOUNDARY = '--=_paperport';
function part(block) {
  if (block.kind === 'para') {
    return ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', block.role === 'body' ? [] : `Content-Description: ${block.role}`, '',
      block.runs.map(({ text }) => text).join('').split('\n').map(soft)];
  }
  const called = visible(block.name) ? `filename="${block.name.replaceAll('"', '\\"')}"`
    : `filename*=UTF-8''${[...utf(block.name)].map((byte) => (/[\w.-]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `%${hex2(byte)}`)).join('')}`;
  const body = base64(block.bytes);
  return ['Content-Type: application/octet-stream', 'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; ${called}${block.modified === null ? '' : `; modified=${block.modified}`}`, '', body ? body.match(/.{1,60}/g) : ''];
}
export const written = ({ title, author, created, blocks }) => bytesOf(lines(
  title ? `Subject: ${words(title)}` : [], author ? `From: ${words(author)}` : [], created ? `Date: ${created}` : [], 'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="=_paperport"', '', blocks.map((block) => [BOUNDARY, part(block)]), `${BOUNDARY}--`));

const mixed = (...parts) => [lines('Content-Type: multipart/mixed; boundary=b', ''), parts.map((one) => ['--b\r\n', one, '\r\n']), '--b--\r\n'];

point(import.meta.url, ['mail'],
  '[1.5, 14.1, 14.2, 14.3, 14.4, 14.5, 14.6, 14.7, 14.9, 14.10, 14.11] mail: folded heads, encoded words and nested quotes are taken apart, and a fault is at its head, byte or body',
  ({ codec }) => {
  reads(codec, file(
    'SUBJECT:=?UTF-8?b?WsO2?=\r\n\t=?iso-8859-1?Q?_caf=e9=3f?= and\n  =?us-ascii?q?more?=\t\r\nfrom: a=?utf-8?Q?=C3=A9?=b  c\nDate:\r\n 2000-02-29 \nMime-Version: 7\r\n\r\nGr',
    utf('üß'), 'e\r\n\n--b\r\n',
  ), docOf(meta('Zö café? and  more', 'aéb  c', '2000-02-29'), paper('body', ['Grüße\n\n--b\n'])), 'a letter that is one paragraph');
  reads(codec, file(lines('content-disposition: ATTACHMENT; FileName=x; filename="y"', 'Content-Type: text/plain', 'Content-Transfer-Encoding: Base64', ''), 'AP\t9A\r\n AQ= =\n'),
    docOf(meta(), data('x', null, 0, 255, 64, 1)), 'a letter that is one file');
  reads(codec, file(lines(
    'Content-Transfer-Encoding: x-none', 'Content-Type: Multipart/Anything ; x="a;b" ;BOUNDARY="a \\"b\\\\"', ' ;y=z', '', '--a "b\\ \t',
    '', 'no heads', '--a "b\\', 'Content-Type: text/plain; charset="ISO-8859-1"', 'Content-Description: quote', 'Content-Transfer-Encoding: QUOTED-printable', '',
    'caf=E9=3d =  ', ' b=  \t', '=\t', 'c \t', 'd=20 ', '--a "b\\', 'Content-Disposition: inline; filename=no', 'Content-Description:  head ', '', '--a "b', '--a "b\\x', '--a "b\\',
    'Content-Type: image/png', "Content-Disposition: inline; filename=\"no\"; filename*=iso-8859-1'de'%e9/%C9%20x; modified=0000000007", '', '', '--a "b\\',
    'Content-Disposition: attachment; filename="a \\"b\\" c"; modified=8589934591', 'Content-Transfer-Encoding: binary', '', 'one', '', '--a "b\\-- ', ' ',
  )), docOf(meta(), paper('body', ['no heads']), paper('quote', ['café=  bc\nd ']), paper('head', ['--a "b\n--a "b\\x']), data('é/É x', 7),
    data('a "b" c', 8589934591, 'one\r\n')), 'five parts');

  const whole = (...heads) => [lines(...heads, ''), 'text'], encoded = (word) => whole(`▲Subject: ${word}`), typed = (value) => whole(`▲Content-Type: ${value}`);
  const inPart = (heads, ...body) => mixed([lines('', 'first').slice(0, -2)], [lines(...heads, ''), ...body]);
  const asFile = (rest) => inPart([`▲Content-Disposition: attachment${rest}`], 'text');
  breaks(codec, [
    ['a head past 7E', 'SYNTAX', whole('From: caf▲\xe9')],
    ['a line without a colon', 'SYNTAX', whole('From: a', '▲Subject')],
    ['a space in a name', 'SYNTAX', whole('▲Reply To: a')],
    ['a day in the style of letters', 'SYNTAX', whole('From: a', '▲Date: Sat, 1 Jan 2000 00:00:00 +0000')],
    ['a word of bad base64', 'SYNTAX', encoded('a =?utf-8?B?WsO?=')],
    ['a word with half an =XX', 'SYNTAX', encoded('=?utf-8?Q?a=4?=')],
    ['a word that is not UTF-8', 'SYNTAX', encoded('=?utf-8?Q?=C3?= =?utf-8?Q?=B6?=')],
    ['a word of ASCII past 7F', 'SYNTAX', encoded('=?us-ascii?Q?=E9?=')],
    ['a word in another character set', 'UNSUPPORTED', encoded('=?koi8-r?B?QQ==?=')],
    ['a semicolon too many', 'SYNTAX', typed('text/plain; charset=utf-8;')],
    ['a space before the equals sign', 'SYNTAX', typed('text/plain; charset =utf-8')],
    ['quotes that do not close', 'SYNTAX', typed('text/plain; charset="utf-8')],
    ['a text in another character set', 'UNSUPPORTED', typed('text/plain; charset=utf-16')],
    ['parts without a boundary', 'SYNTAX', typed('multipart/mixed; bound=b')],
    ['an empty boundary', 'SYNTAX', typed('multipart/mixed; boundary=""')],
    ['an unknown encoding', 'UNSUPPORTED', inPart(['▲Content-Transfer-Encoding: uuencode'], 'text')],
    ['a part without an empty line', 'SYNTAX', mixed(['▲', lines('Content-Type: text/plain')])],
    ['= before a letter', 'SYNTAX', inPart(['Content-Transfer-Encoding: quoted-printable'], 'a=3D\r\nb▲=G1')],
    ['half an =XX', 'SYNTAX', inPart(['Content-Transfer-Encoding: quoted-printable'], 'a▲=3\r\nb')],
    ['a letter that is not base64', 'SYNTAX', inPart(['Content-Transfer-Encoding: base64'], 'YWJj\r\nYW▲-j')],
    ['base64 cut off', 'SYNTAX', inPart(['Content-Transfer-Encoding: base64'], '▲YWJj\r\nYWJ')],
    ['= in the middle of base64', 'SYNTAX', inPart(['Content-Transfer-Encoding: base64'], '▲YQ==YWJj')],
    ['three =', 'SYNTAX', inPart(['Content-Transfer-Encoding: base64'], '▲YWJjY===')],
    ['a text that is not UTF-8', 'SYNTAX', inPart(['Content-Type: text/plain'], '▲caf\xe9')],
    ['a text that is not ASCII', 'SYNTAX', inPart(['Content-Type: text/plain; charset=US-ASCII'], '▲caf\xe9')],
    ['a text with a control byte', 'SYNTAX', inPart(['Content-Type: text/plain; charset=iso-8859-1'], '▲caf\x1b')],
    ['a file name without its language', 'SYNTAX', asFile("; filename*=utf-8'a")],
    ['a file name with half a %XX', 'SYNTAX', asFile("; filename*=utf-8''a%4")],
    ['a file name that is not UTF-8', 'SYNTAX', asFile("; filename*=utf-8''%E9")],
    ['a time with a point', 'SYNTAX', asFile('; filename=a; modified=1.5')],
    ['a time too late', 'SYNTAX', asFile('; filename=a; modified=8589934592')],
  ]);
  const heads = lines('Subject: a', 'Date: 2000-01-01'), body = mixed(['\r\nfirst']).flat(Infinity).join('');
  cutShort(codec, bytesOf(heads, body), [0, heads.length, heads.length - 2, heads.length - 18, ...range(heads.length + body.length - 10, heads.length + body.length - 4)]);
});

point(import.meta.url, ['mail'],
  '[1.12, 2.4, 14.12, 14.13, 14.14, 14.15] mail: written lines are cut at 64 and 60 characters, and titles at 45 bytes, always between whole units',
  ({ codec, r }) => {
  const a = (count) => 'a'.repeat(count);
  for (const [note, head, ...blocks] of [
    ['nothing', meta()], ['lines of 62 to 66', meta(), ...range(62, 67).map((count) => paper('body', [a(count)]))],
    ['the last character needs three', meta(),
      ...range(60, 65).flatMap((count) => [paper('body', [`${a(count)} `]), paper('head', [`${a(count)}=`]), paper('quote', [`${a(count)}=b`]), paper('body', [`${a(count)}é\n${a(count)}\t`])])],
    ['line ends', meta(), paper('body', ['\n']), paper('body', ['\n\n a \n\tb\t\n--=_paperport\n.']), paper('body'), paper('body', ['\u0085=\u00a0'])],
    ['titles of 45 bytes', meta('é'.repeat(23), `${a(44)}é${a(45)}`, '1900-01-01')], ['plain titles', meta(a(200), 'a =? b')], ['other titles', meta('a ?= b = c', `${a(43)}😀 ${'語'.repeat(31)}`)],
    ['files', meta(), ...[0, 1, 2, 44, 45, 46, 90].map((count) => data(`f${count}`, count, r.bytes(count)))],
    ['names', meta(), ...['a b;c="d".x', "it's 100%", 'dir/é_-.~ x', '語/"a"', '\u0085'].map((called) => data(called, null, called.length))],
  ]) holds(codec, docOf(head, ...blocks), written(docOf(head, ...blocks)), { note });
  rounds((nth, note) => {
    const doc = docOf(about(r), ...r.some(r.int(0, 4), () => (r.chance(0.5) ? para(r, { longest: 150, styles: [''] }) : data(fileName(r), moment(r), noise(r, 3)))));
    holds(codec, doc, written(doc), { note });
  });
});

point(import.meta.url, ['mail'],
  '[1.8, 1.9, 1.11, 2.3, 14.2, 14.6, 14.8, 14.10, 14.11, 14.12] mail: what stands around and between the parts is told once, and styles are lost paragraph by paragraph',
  ({ codec, r }) => {
  reads(codec, file(
    lines('▼Received: a', ' b: c', 'Subject: One', '▼subject: Two', 'Date: 1999-01-01', '▼Date: 1999-01-02', 'Content-Description: unseen',
      'Content-Type: multipart/mixed; boundary="b"', '▼Content-Type: text/plain', 'From: '),
    '\r\n \t\r\n▼This is a letter\r\nin parts\r\n',
    '--b\r\n▼Subject: no\r\n▼Content-Description: title\r\n\r\none\r\n',
    '--b\r\n▼Content-Type: multipart/mixed; boundary=c\r\n\r\n--c\r\n\r\ntwo\r\n--c--\r\n', '--b\r\n▼Content-Type: message/rfc822\r\n\r\n\xff\r\n',
    '--b\r\n△Content-Type: application/pdf\r\n\r\n%PDF\r\n', '--b\r\n△Content-Disposition: attachment; filename="../a"\r\n▼Content-Description: a\r\n\r\nx\r\n',
    '--b\r\nContent-Disposition: attachment; filename=b\r\n▼Content-Disposition: inline\r\n\r\n\r\n', '--b--\r\n\r\n \t ▼and more\r\nand more\r\n',
  ), docOf(meta('One', '', '1999-01-01'), paper('body', ['one']), data('unnamed', null, '%PDF'), data('unnamed', null, 'x'), data('b', null)));

  const doc = docOf(about(r), paper('head', ['a '], ['b', 'b'], [' c\n', 'i'], ['d']), picture(r), paper('body', ['all', 'bi']), data('a', null), paper('quote', ['plain']), paper('quote'));
  const left = { ...doc, blocks: [paper('head', ['a b c\nd']), paper('body', ['all']), ...doc.blocks.slice(3)] };
  holds(codec, doc, written(left), { left, losses: [['CHANGED', 'blocks[0].runs'], ['DROPPED', 'blocks[1]'], ['CHANGED', 'blocks[2].runs']] });
  rounds((nth, note) => {
    const styled = docOf(about(r), ...r.some(3, () => para(r))), flat = styled.blocks.map(({ role, runs }) => paper(role, ...(runs.length ? [[runs.map(({ text }) => text).join('')]] : [])));
    const losses = styled.blocks.flatMap(({ runs }, index) => (runs.some(({ bold, italic }) => bold || italic) ? [['CHANGED', `blocks[${index}].runs`]] : []));
    holds(codec, styled, written({ ...styled, blocks: flat }), { losses, left: { ...styled, blocks: flat }, note });
  });

  const text = name(r, WILD, 40);
  measures(codec, written(docOf(meta(), paper('body', [text]), data('a', null, r.bytes(70)), paper('body'), data('b', null, 1))), { blocks: 4, units: text.length + 71 });
  tooMuch(codec, bytesOf(mixed(...range(0, 10001).map(() => '\r\n'))), undefined, 'ten thousand parts and one');
});
