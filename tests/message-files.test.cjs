const { test } = require('node:test');
const assert = require('node:assert/strict');
const { withFiles, splitFiles } = require('./helpers/hook-harness.cjs').rendererLoader()('src/shared/message-files.ts');

const file = (name, more) => ({ name, size: 12, path: `C:\\docs\\${name}`, ...more });
const NOTE = withFiles('', [file('a.pdf')]);

test('the note names each file with its path and comes off again exactly, whatever the names and the words hold', () => {
  const names = ['报告 "终稿" [v2] (1).pdf', "it's `x`.zip", 'line\nbreak\r\n\n.txt', `x\n\n${NOTE}`, NOTE.split('\n')[0], '👩‍💻\u2028é.ts', '\ud800.bin', '- {"name":"a"}'];
  const files = [...names.map(name => file(name)), { name: 'src', size: null, path: '/home/a/src', folder: true }, file('empty', { size: 0 })];
  for (const text of ['', 'Look at these', 'ends in breaks\n\n\n', '\n\n', ` ${NOTE}`, NOTE, `quoted\n\n${NOTE}`]) {
    assert.deepEqual(splitFiles(withFiles(text, files)), { files, rest: text });
    assert.deepEqual(splitFiles(withFiles(text, [])), { files: [], rest: text }, 'a pasted note is only words when nothing is attached');
  }
  assert.equal(withFiles('plain', []), 'plain');
  assert.ok(withFiles('hi', [file('a.pdf')]).startsWith('hi\n'), 'the owner’s words come first');
});

test('words that only look like the note come back unchanged', () => {
  const [head, line] = NOTE.split('\n');
  for (const text of ['', head, `hi\n\n${head}`, `hi\n${NOTE}`, `\n\n${NOTE}`, `${NOTE}\n`, `${NOTE}\nmore`, `${NOTE} `, NOTE.replace('\n', '\r\n'), line, `${head}\n- a.pdf`, `${head}\n- null`,
    NOTE.replace('"size":12', '"size":-1'), NOTE.replace('"size":12', '"size": 12'), NOTE.replace('"size":12', '"size":"12"'), NOTE.replace('}', ',"folder":false}'),
    NOTE.replace('}', ',"more":1}'), NOTE.replace('"a.pdf"', '""')]) assert.deepEqual(splitFiles(text), { files: [], rest: text }, JSON.stringify(text));
});
