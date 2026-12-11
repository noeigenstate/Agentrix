import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIni, parseDocument, stringifyIni } from '../src/ini.js';

test('reads global keys, sections and comments', () => {
  const text = ['name = demo', '# a comment', '[server]', 'port = 8080'].join('\n');
  assert.deepEqual(parseIni(text), { globals: { name: 'demo' }, sections: { server: { port: '8080' } } });
});

test('changes a value and keeps the comments', () => {
  const doc = parseDocument(['# settings', '[server]', 'port = 8080', ''].join('\n'));
  doc.set('server', 'port', 9090);
  assert.equal(doc.stringify(), ['# settings', '[server]', 'port = 9090', ''].join('\n'));
});

test('writes an object and reads it back', () => {
  const obj = { globals: { a: '1' }, sections: { s: { b: 'two' } } };
  assert.deepEqual(parseIni(stringifyIni(obj)), obj);
});
